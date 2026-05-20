/* Telegram Crypto — content script v5.2
 *
 * AES-256-GCM with key derived via PBKDF2.
 * Format: PREFIX + base64( salt[16] | iv[12] | ciphertext+tag )
 *
 * v5.2: PBKDF2 600k iterations (with 100k legacy fallback for old messages).
 */
(() => {
  "use strict";

  const PREFIX = "🔐";
  let passphrase = "";
  let enabled = false;
  let showDecrypted = true;
  let sendingEncrypted = false;

  const api = (typeof browser !== "undefined") ? browser : chrome;

  /* ────────── Persistence ────────── */
  api.storage.local.get(["passphrase", "showDecrypted"]).then(d => {
    if (typeof d.passphrase === "string") passphrase = d.passphrase;
    if (typeof d.showDecrypted === "boolean") showDecrypted = d.showDecrypted;
    loadChatState();
  }).catch(() => {});

  api.storage.onChanged.addListener(changes => {
    if (changes.passphrase?.newValue != null) {
      passphrase = changes.passphrase.newValue;
      applyState();
      if (enabled) reprocess();
    }
  });

  /* ────────── Per-chat state ────────── */
  const getChatKey = () => {
    const hash = location.hash || "";
    if (hash.length > 1) return "tc_chat_" + hash.replace(/[^a-zA-Z0-9_-]/g, "_");
    const title = document.querySelector(".chat-info .peer-title, .top-bar .peer-title, .chat-title");
    if (title) return "tc_chat_" + title.textContent.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
    return null;
  };

  const saveChatState = () => {
    const key = getChatKey();
    if (key) api.storage.local.set({ [key]: enabled }).catch(() => {});
  };

  const loadChatState = () => {
    const key = getChatKey();
    if (!key) { applyState(); return; }
    api.storage.local.get(key).then(d => {
      if (typeof d[key] === "boolean") enabled = d[key];
      applyState();
    }).catch(() => applyState());
  };

  let lastChatKey = null;
  const checkChatChange = () => {
    const key = getChatKey();
    if (key && key !== lastChatKey) {
      lastChatKey = key;
      loadChatState();
    }
  };

  /* ────────── AES-256-GCM ────────── */
  const te = new TextEncoder();
  const td = new TextDecoder();

  // OWASP 2023 recommends 600k for PBKDF2-HMAC-SHA256
  const PBKDF2_ITERATIONS = 600000;
  // Legacy iterations (v5.0/v5.1) — to decrypt already-sent messages
  const LEGACY_ITERATIONS = 100000;

  const deriveKey = async (pass, salt, iterations = PBKDF2_ITERATIONS) => {
    const keyMaterial = await crypto.subtle.importKey(
      "raw", te.encode(pass), "PBKDF2", false, ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  };

  const encryptText = async (plaintext) => {
    if (!passphrase) throw new Error("No passphrase");
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv   = crypto.getRandomValues(new Uint8Array(12));
    const key  = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
    const ct   = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      te.encode(plaintext)
    );
    const buf = new Uint8Array(salt.length + iv.length + ct.byteLength);
    buf.set(salt, 0);
    buf.set(iv, salt.length);
    buf.set(new Uint8Array(ct), salt.length + iv.length);
    let binary = "";
    buf.forEach(b => binary += String.fromCharCode(b));
    return PREFIX + btoa(binary);
  };

  // Try 600k first, fall back to 100k (v5.0/v5.1 compatibility)
  const decryptCipher = async (b64Maybe) => {
    if (!passphrase) return null;
    const b64 = b64Maybe.startsWith(PREFIX) ? b64Maybe.slice(PREFIX.length) : b64Maybe;
    try {
      const binary = atob(b64.trim());
      const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
      if (bytes.length < 29) return null;
      const salt = bytes.slice(0, 16);
      const iv   = bytes.slice(16, 28);
      const ct   = bytes.slice(28);

      // Try 600k first (current default)
      try {
        const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
        const pt  = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
        return td.decode(pt);
      } catch { /* try legacy */ }

      // Fallback: 100k (old messages)
      try {
        const key = await deriveKey(passphrase, salt, LEGACY_ITERATIONS);
        const pt  = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
        return td.decode(pt);
      } catch { return null; }
    } catch {
      return null;
    }
  };

  /* ────────── Input ────────── */
  const findInput = () => {
    const candidates = Array.from(
      document.querySelectorAll(".input-message-input[contenteditable='true']")
    ).filter(el => el.offsetParent !== null
                && !el.classList.contains("input-field-input-fake")
                && el.offsetWidth > 100);
    if (candidates.length) return candidates[0];
    const all = Array.from(document.querySelectorAll("[contenteditable='true']"))
      .filter(el => el.offsetParent !== null && el.offsetWidth > 200);
    all.sort((a, b) => b.offsetWidth - a.offsetWidth);
    return all[0] || null;
  };

  /* ────────── Auto-encryption on send ────────── */
  const replaceInputText = (input, text) => {
    input.focus();
    document.execCommand("selectAll", false, null);
    document.execCommand("insertText", false, text);
    if ((input.innerText || input.textContent || "").trim() !== text) {
      input.textContent = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  };

  document.addEventListener("keydown", async e => {
    if (e.key !== "Enter" || e.shiftKey || !enabled || sendingEncrypted) return;
    const input = findInput();
    if (!input || document.activeElement !== input) return;

    const text = (input.innerText || input.textContent || "").trim();
    if (!text || text.startsWith(PREFIX)) return;
    if (!passphrase) { console.warn("[Telegram Crypto] no passphrase"); return; }

    e.preventDefault();
    e.stopImmediatePropagation();

    try {
      const cipher = await encryptText(text);
      replaceInputText(input, cipher);
      sendingEncrypted = true;
      input.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", keyCode: 13, which: 13,
        bubbles: true, cancelable: true
      }));
      setTimeout(() => {
        input.dispatchEvent(new KeyboardEvent("keyup", {
          key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true
        }));
        sendingEncrypted = false;
      }, 50);
    } catch (err) {
      console.error("[Telegram Crypto] encryption error:", err);
      sendingEncrypted = false;
    }
  }, true);

  document.addEventListener("mousedown", async e => {
    if (!enabled || !passphrase) return;
    const btn = e.target.closest(
      ".btn-send, .send-button, [class*='send'], button.btn-circle"
    );
    if (!btn) return;
    const input = findInput();
    if (!input) return;
    const text = (input.innerText || input.textContent || "").trim();
    if (!text || text.startsWith(PREFIX)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    try {
      const cipher = await encryptText(text);
      replaceInputText(input, cipher);
      setTimeout(() => btn.click(), 50);
    } catch (err) {
      console.error("[Telegram Crypto] encryption error:", err);
    }
  }, true);

  /* ────────── Floating UI ────────── */
  let container = null, powerBtn = null, modeBtn = null;
  const BTN_STYLE = {
    display: "flex", alignItems: "center", justifyContent: "center",
    width: "34px", height: "34px", borderRadius: "50%", border: "none",
    color: "white", fontSize: "16px", cursor: "pointer",
    padding: "0", margin: "0",
    transition: "background .2s, transform .15s, opacity .2s",
    userSelect: "none",
  };

  const POWER_BTN_STYLE = {
    display:       "flex",
    alignItems:    "center",
    justifyContent:"center",
    height:        "30px",
    padding:       "0 14px",
    borderRadius:  "15px",
    border:        "none",
    color:         "white",
    fontSize:      "12px",
    fontWeight:    "600",
    fontFamily:    "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    letterSpacing: "0.3px",
    whiteSpace:    "nowrap",
    cursor:        "pointer",
    transition:    "background .2s, transform .15s, opacity .2s",
    userSelect:    "none",
  };

  const createUI = () => {
    if (container) return;
    container = document.createElement("div");
    container.id = "tc-controls";

    powerBtn = document.createElement("button");
    powerBtn.type = "button";
    Object.assign(powerBtn.style, POWER_BTN_STYLE);
    powerBtn.addEventListener("mousedown", e => { e.preventDefault(); e.stopPropagation(); });
    powerBtn.addEventListener("click", e => {
      e.preventDefault(); e.stopPropagation();
      if (!passphrase) {
        alert("Set a passphrase first by clicking the extension icon.");
        return;
      }
      enabled = !enabled;
      saveChatState();
      applyState();
      if (enabled) reprocess();
      else restoreOriginals();
    });

    modeBtn = document.createElement("button");
    modeBtn.type = "button";
    Object.assign(modeBtn.style, BTN_STYLE);
    modeBtn.addEventListener("mousedown", e => { e.preventDefault(); e.stopPropagation(); });
    modeBtn.addEventListener("click", e => {
      e.preventDefault(); e.stopPropagation();
      showDecrypted = !showDecrypted;
      api.storage.local.set({ showDecrypted });
      applyState();
      reprocess();
    });

    container.appendChild(powerBtn);
    container.appendChild(modeBtn);
    document.body.appendChild(container);
    applyState();
  };

  // SVG icons for the mode button (Feather Icons style)
  const EYE_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" ' +
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>' +
    '<circle cx="12" cy="12" r="3"/></svg>';

  const EYE_OFF_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" ' +
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/>' +
    '<path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/>' +
    '<path d="m14.12 14.12-4.24-4.24"/>' +
    '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/>' +
    '<line x1="1" y1="1" x2="23" y2="23"/></svg>';

  const applyState = () => {
    if (!powerBtn || !modeBtn) return;
    const noKey = !passphrase;
    powerBtn.textContent = noKey
      ? "🔑 No Key"
      : enabled ? "🔒 Encrypted Channel" : "🔓 Clear Channel";
    powerBtn.style.background = noKey
      ? "rgba(200,160,40,0.95)"
      : enabled ? "rgba(42,171,238,0.95)" : "rgba(120,120,120,0.85)";
    powerBtn.title = noKey
      ? "No passphrase — set it in the extension icon"
      : enabled ? "AES-GCM ENABLED — click to disable"
                : "Encryption DISABLED — click to enable";
    powerBtn.style.boxShadow = enabled && !noKey
      ? "0 0 10px rgba(42,171,238,0.5), 0 2px 6px rgba(0,0,0,0.25)"
      : "0 2px 6px rgba(0,0,0,0.2)";
    if (enabled && !noKey) {
      modeBtn.style.display = "flex";
      modeBtn.innerHTML = showDecrypted ? EYE_SVG : EYE_OFF_SVG;
      modeBtn.style.background = showDecrypted
        ? "rgba(42,171,238,0.85)" : "rgba(120,120,120,0.85)";
      modeBtn.title = showDecrypted
        ? "Showing decrypted text — click to hide"
        : "Decrypted text hidden — click to show";
    } else {
      modeBtn.style.display = "none";
    }
  };

  const positionUI = () => {
    const input = findInput();
    if (!input) { if (container) container.style.display = "none"; return; }
    createUI();
    const rect = input.getBoundingClientRect();
    // Anchor the container by its RIGHT edge near the input's left edge so it
    // grows leftwards as the text inside changes width.
    // Margin is large enough to clear Telegram's own emoji button (~40px wide)
    // that lives just inside the input's left edge.
    const margin = 60;
    const totalHeight = enabled ? 76 : 30; // power (30) + gap (8) + mode (34) ≈ 72
    Object.assign(container.style, {
      display: "flex", flexDirection: "column", gap: "8px",
      alignItems: "flex-end",
      position: "fixed", zIndex: "2147483647",
      top:   `${rect.top + rect.height / 2 - totalHeight / 2}px`,
      right: `${Math.max(4, window.innerWidth - rect.left + margin)}px`,
      left:  "auto",
    });
  };

  /* ────────── Detection + decryption ──────────
   * Two detection paths:
   *  (a) text node starts with PREFIX
   *  (b) text node is pure base64 AND a nearby ancestor contains PREFIX
   */
  const BASE64_RE = /^[A-Za-z0-9+/]+=*$/;

  const isOurCipher = (textNode) => {
    const raw = textNode.textContent;
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    // Case (a): text already starts with 🔐
    if (trimmed.startsWith(PREFIX)) return trimmed;

    // Case (b): pure base64 text and 🔐 emoji in ancestor
    if (trimmed.length < 28 || !BASE64_RE.test(trimmed)) return null;

    let anc = textNode.parentElement;
    for (let i = 0; i < 6 && anc; i++) {
      // Look for the emoji as text, <img alt="🔐"> or <span data-emoji="🔐">
      if (anc.textContent.includes(PREFIX)) return PREFIX + trimmed;
      if (anc.querySelector?.('img[alt="🔐"], [data-emoji="🔐"]')) return PREFIX + trimmed;
      anc = anc.parentElement;
    }
    return null;
  };

  /* Async queue */
  let decryptQueue = [];
  let decryptRunning = false;

  const enqueueDecrypt = (node) => {
    decryptQueue.push(node);
    if (!decryptRunning) runDecryptQueue();
  };

  /* HTML escape + linkify URLs, mentions, hashtags + preserve line breaks.
   * Order matters: escape FIRST (so any "<" in plaintext becomes "&lt;"),
   * then URLs, then mentions/hashtags (their regex won't re-match inside
   * already-linked URLs), then newlines.
   */
  const URL_RE = /(\bhttps?:\/\/[^\s<>"']+|\bwww\.[^\s<>"']+)/g;
  // Mentions: @username — only ASCII (Telegram username spec: 5-32 chars, but
  // we accept 3+ to be forgiving). Must be preceded by whitespace or string start.
  const MENTION_RE = /(^|\s)(@[a-zA-Z][a-zA-Z0-9_]{2,31})/g;
  // Hashtags: #topic — supports Unicode letters/numbers.
  const HASHTAG_RE = /(^|\s)(#[\p{L}][\p{L}\p{N}_]{0,49})/gu;
  const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const LINK_COLOR = "#2aabee";
  const linkify = (text) => {
    let result = text.replace(/[&<>"']/g, c => HTML_ESCAPES[c]);

    // 1. URLs (run first so #fragments inside URLs aren't picked up as hashtags)
    result = result.replace(URL_RE, url => {
      const href = url.startsWith("www.") ? "https://" + url : url;
      return `<a href="${href}" target="_blank" rel="noopener noreferrer">${url}</a>`;
    });

    // 2. Mentions @user → link to t.me/user
    result = result.replace(MENTION_RE, (_, pre, mention) => {
      const username = mention.slice(1);
      return `${pre}<a href="https://t.me/${username}" target="_blank" rel="noopener noreferrer" ` +
             `style="color:${LINK_COLOR};text-decoration:none;font-weight:500;">${mention}</a>`;
    });

    // 3. Hashtags #topic → styled span (no real navigation; Telegram's own
    // hashtag search is in-app and not addressable via a public URL)
    result = result.replace(HASHTAG_RE, (_, pre, tag) =>
      `${pre}<span style="color:${LINK_COLOR};font-weight:500;cursor:pointer;" ` +
      `title="Hashtag">${tag}</span>`
    );

    // 4. Line breaks LAST
    return result.replace(/\n/g, "<br>");
  };

  const runDecryptQueue = async () => {
    decryptRunning = true;
    while (decryptQueue.length) {
      const node = decryptQueue.shift();
      if (!document.body.contains(node)) continue;
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.dataset.tcMode === String(showDecrypted)) continue;

      // Determine the original cipher
      let cipher = parent.dataset.tcOrig;
      if (!cipher) {
        cipher = isOurCipher(node);
        if (!cipher) continue;
        parent.dataset.tcOrig = cipher;
        parent.dataset.tcRaw = node.textContent;
      }

      // Get or create the wrapper span that holds our content
      let wrapper = parent.querySelector('span[data-tc-wrapper="1"]');
      if (!wrapper) {
        wrapper = document.createElement("span");
        wrapper.setAttribute("data-tc-wrapper", "1");
        if (node.parentNode) {
          node.parentNode.replaceChild(wrapper, node);
        } else {
          parent.appendChild(wrapper);
        }
      }

      if (showDecrypted) {
        const plain = await decryptCipher(cipher);
        if (plain !== null) {
          // Set innerHTML so URLs become clickable <a> tags
          wrapper.innerHTML = "🔓 " + linkify(plain);
          parent.style.outline = "1px dashed rgba(80,160,220,0.5)";
          parent.style.borderRadius = "4px";
          parent.title = "Decrypted (AES-GCM)";
        } else {
          wrapper.textContent = node.textContent || cipher;
          parent.title = "⚠️ Could not decrypt — is the passphrase correct?";
        }
      } else {
        // Raw view: show the original ciphertext as plain text
        wrapper.textContent = parent.dataset.tcRaw || cipher;
        parent.style.outline = "1px dashed rgba(200,80,80,0.4)";
        parent.style.borderRadius = "4px";
        parent.title = "Raw ciphertext (AES-GCM)";
      }
      parent.dataset.tcMode = String(showDecrypted);
    }
    decryptRunning = false;
  };

  const processAllTextNodes = () => {
    if (!enabled || !passphrase) return;
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode: node => {
          if (!node.textContent || !node.textContent.trim()) return NodeFilter.FILTER_REJECT;
          const parent = node.parentElement;
          if (!parent) return NodeFilter.FILTER_REJECT;
          if (parent.closest("[contenteditable='true']")) return NodeFilter.FILTER_REJECT;
          if (parent.closest("#tc-controls")) return NodeFilter.FILTER_REJECT;
          // Don't reprocess content inside our own wrapper spans (which contain
          // links, line breaks, etc — all generated by us)
          if (parent.closest('[data-tc-wrapper="1"]')) return NodeFilter.FILTER_REJECT;
          if (parent.dataset.tcMode === String(showDecrypted)) return NodeFilter.FILTER_REJECT;
          if (parent.dataset.tcOrig) return NodeFilter.FILTER_ACCEPT;
          if (isOurCipher(node)) return NodeFilter.FILTER_ACCEPT;
          return NodeFilter.FILTER_REJECT;
        }
      }
    );
    let n;
    while ((n = walker.nextNode())) enqueueDecrypt(n);
  };

  const restoreOriginals = () => {
    document.querySelectorAll("[data-tc-orig]").forEach(el => {
      // Replace our wrapper span (if present) with a plain text node
      // containing the original ciphertext.
      const wrapper = el.querySelector('span[data-tc-wrapper="1"]');
      const original = el.dataset.tcRaw || el.dataset.tcOrig;
      if (wrapper) {
        wrapper.parentNode.replaceChild(document.createTextNode(original), wrapper);
      } else {
        // Fallback: rewrite the first text node in the element
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const n = walker.nextNode();
        if (n) n.textContent = original;
      }
      el.removeAttribute("data-tc-orig");
      el.removeAttribute("data-tc-raw");
      el.removeAttribute("data-tc-mode");
      el.style.outline = "";
      el.style.borderRadius = "";
      el.title = "";
    });
  };

  // Re-render all messages that have already been wrapped, switching their
  // content between decrypted view and raw ciphertext view based on the
  // current showDecrypted flag. Needed because once we replace the original
  // text node with a wrapper span, processAllTextNodes() can no longer find
  // the cipher via the TreeWalker.
  const rerenderWrapped = async () => {
    if (!enabled) return;
    const elements = Array.from(document.querySelectorAll("[data-tc-orig]"));
    for (const el of elements) {
      if (el.dataset.tcMode === String(showDecrypted)) continue;
      const wrapper = el.querySelector('span[data-tc-wrapper="1"]');
      if (!wrapper) continue;
      const cipher = el.dataset.tcOrig;

      if (showDecrypted) {
        const plain = await decryptCipher(cipher);
        if (plain !== null) {
          wrapper.innerHTML = "🔓 " + linkify(plain);
          el.style.outline = "1px dashed rgba(80,160,220,0.5)";
          el.style.borderRadius = "4px";
          el.title = "Decrypted (AES-GCM)";
        } else {
          wrapper.textContent = el.dataset.tcRaw || cipher;
          el.title = "⚠️ Could not decrypt — is the passphrase correct?";
        }
      } else {
        wrapper.textContent = el.dataset.tcRaw || cipher;
        el.style.outline = "1px dashed rgba(200,80,80,0.4)";
        el.style.borderRadius = "4px";
        el.title = "Raw ciphertext (AES-GCM)";
      }
      el.dataset.tcMode = String(showDecrypted);
    }
  };

  const reprocess = () => {
    document.querySelectorAll("[data-tc-mode]").forEach(el => el.removeAttribute("data-tc-mode"));
    rerenderWrapped();      // update already-wrapped messages
    processAllTextNodes();  // find new ciphers that haven't been wrapped yet
  };

  /* ────────── Main loop ────────── */
  const tick = () => { checkChatChange(); positionUI(); processAllTextNodes(); };
  const observer = new MutationObserver(() => {
    if (observer._p) return;
    observer._p = true;
    (window.requestIdleCallback || requestAnimationFrame)(() => { observer._p = false; tick(); });
  });
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("resize", positionUI);
  window.addEventListener("scroll", positionUI, true);
  window.addEventListener("hashchange", () => { lastChatKey = null; checkChatChange(); });
  setInterval(tick, 1000);
  tick();

  console.info("[Telegram Crypto] v5.7 loaded (AES-256-GCM, PBKDF2 600k)");
})();
