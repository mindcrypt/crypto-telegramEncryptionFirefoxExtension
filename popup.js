(() => {
  const api = (typeof browser !== "undefined") ? browser : chrome;
  const input  = document.getElementById("passphrase");
  const toggle = document.getElementById("toggleVis");
  const status = document.getElementById("status");
  const saved  = document.getElementById("saved");
  const fill   = document.getElementById("strengthFill");
  const label  = document.getElementById("strengthLabel");
  const bitsEl = document.getElementById("strengthBits");

  /* ────────── Passphrase strength estimation ──────────
   * Upper-bound entropy estimate in bits:
   *   - Per character: log2(pool_size)
   *   - Pool depends on character classes used
   *   - Penalties for repetitions and single class
   *   - Bonus if looks like diceware (4+ space-separated words)
   */
  const estimateStrength = (p) => {
    if (!p) return { bits: 0, label: "No passphrase", color: "#888", pct: 0 };

    const words = p.trim().split(/\s+/).filter(w => /^[a-zA-Z]{2,}$/.test(w));
    let bits;

    if (words.length >= 4 && p.includes(" ")) {
      // ~11 bits per word (conservative; EFF list ~12.9 bits)
      bits = words.length * 11;
    } else {
      let pool = 0;
      if (/[a-z]/.test(p)) pool += 26;
      if (/[A-Z]/.test(p)) pool += 26;
      if (/[0-9]/.test(p)) pool += 10;
      if (/[^a-zA-Z0-9]/.test(p)) pool += 32;
      bits = p.length * Math.log2(pool || 1);
      if (/(.)\1{2,}/.test(p)) bits *= 0.7;
      if (/0123|1234|2345|3456|4567|5678|6789|abcd|bcde|cdef/i.test(p)) bits *= 0.8;
      const classes = [/[a-z]/.test(p), /[A-Z]/.test(p), /[0-9]/.test(p), /[^a-zA-Z0-9]/.test(p)]
        .filter(Boolean).length;
      if (classes === 1) bits *= 0.7;
    }

    bits = Math.floor(bits);
    let lbl, color;
    if (bits < 40)       { lbl = "Very weak";   color = "#e05050"; }
    else if (bits < 60)  { lbl = "Weak";        color = "#e89500"; }
    else if (bits < 80)  { lbl = "Acceptable";  color = "#cccc00"; }
    else if (bits < 100) { lbl = "Strong";      color = "#88c050"; }
    else                 { lbl = "Very strong"; color = "#34a853"; }

    const pct = Math.min(100, (bits / 120) * 100);
    return { bits, label: lbl, color, pct };
  };

  const updateUI = (pass) => {
    if (pass) {
      status.innerHTML = '<span class="dot on"></span> Passphrase set (' + pass.length + ' characters)';
    } else {
      status.innerHTML = '<span class="dot off"></span> No passphrase set';
    }
    const s = estimateStrength(pass);
    fill.style.width = s.pct + "%";
    fill.style.background = s.color;
    label.textContent = s.label;
    label.style.color = s.color;
    bitsEl.textContent = s.bits > 0 ? "~" + s.bits + " bits" : "";
  };

  const showSaved = () => {
    saved.classList.add("show");
    setTimeout(() => saved.classList.remove("show"), 1200);
  };

  api.storage.local.get("passphrase").then(d => {
    const pass = d.passphrase || "";
    input.value = pass;
    updateUI(pass);
  });

  let debounce = null;
  input.addEventListener("input", () => {
    updateUI(input.value);
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      api.storage.local.set({ passphrase: input.value }).then(showSaved);
    }, 400);
  });

  toggle.addEventListener("click", () => {
    const isPass = input.type === "password";
    input.type = isPass ? "text" : "password";
    toggle.textContent = isPass ? "🙈" : "👁️";
    toggle.title = isPass ? "Hide" : "Show";
  });
})();
