// Small improvements only. Every page works without this file.
for (const t of document.querySelectorAll("time[datetime]"))
  t.textContent =
    t.dataset.style === "day"
      ? // Written the way plan messages write it, and in the same zone, so one date never appears as two.
        new Date(t.dateTime).toLocaleDateString("en-AU", {
          day: "numeric",
          month: "short",
          year: "numeric",
          timeZone: "UTC",
        })
      : new Date(t.dateTime).toLocaleString(undefined, {
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        });
const zone = document.querySelector("[data-zone]");
if (zone) {
  const mine = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if ([...zone.options].some((o) => o.value === mine)) zone.value = mine;
}
for (const b of document.querySelectorAll("[data-copy]")) {
  b.hidden = false;
  b.onclick = async () => {
    const code = b.parentElement.querySelector("code"),
      label = b.textContent;
    try {
      await navigator.clipboard.writeText(code.textContent);
      b.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(code);
      b.textContent = "Selected";
    }
    setTimeout(() => (b.textContent = label), 2000);
  };
}
for (const b of document.querySelectorAll("[data-confirm]")) {
  const label = b.innerHTML;
  b.onclick = (e) => {
    if (b.dataset.ready) return;
    e.preventDefault();
    b.dataset.ready = "1";
    b.textContent = b.dataset.confirm;
    b.classList.add("danger");
  };
  b.onblur = () => {
    delete b.dataset.ready;
    b.innerHTML = label;
    b.classList.remove("danger");
  };
}
// A command that sends names must never stay on the page once the box says no. The page hides it by itself. This asks for
// one that agrees with the box, and the old code stops working.
const pairing = document.querySelector(".pairing"),
  names = document.getElementById("names"),
  paired = pairing?.querySelector(".paired");
if (paired) {
  const word = () => (names.checked ? "on" : "off"),
    changed = pairing.querySelector(".changed"),
    said = changed.textContent;
  const agree = async () => {
    if (pairing.classList.contains("asking")) return;
    pairing.classList.add("asking");
    try {
      // The box may change again before the answer comes. A code for the choice before it was already replaced.
      for (let asked; asked !== word();) {
        asked = word();
        changed.textContent = said;
        const r = await fetch("/connect/names", {
          method: "POST",
          redirect: "error",
          body: new URLSearchParams({
            csrf: pairing.querySelector('[name="csrf"]').value,
            for: pairing.querySelector('[name="for"]').value,
            ...(asked === "on" && { names: "1" }),
          }),
        });
        const next = r.ok && (await r.json());
        // Without a new command nothing may be copied, also if the box went back to what it was.
        pairing.dataset.for = next.command ? asked : "none";
        if (next.note) changed.textContent = next.note;
        paired.querySelector("code").textContent = next.command || "";
        if (next.command)
          paired.querySelector(".choice").textContent = next.choice;
      }
    } catch {
      pairing.dataset.for = "none";
      paired.querySelector("code").textContent = "";
    }
    pairing.classList.remove("asking");
  };
  names.onchange = agree;
  // A yes is for one account. The page then hides the old command, and the server does the same without scripts.
  const { owner, for: issued } = pairing.querySelector("form").elements;
  owner.oninput = () => {
    if (owner.value.trim().toLowerCase() !== issued.value.toLowerCase())
      names.checked = false;
  };
  // Going back to the page can bring back an older box.
  addEventListener("pageshow", () => {
    if (word() !== pairing.dataset.for) agree();
  });
}
const poll = document.querySelector("[data-poll]");
if (poll)
  setInterval(async () => {
    if (document.hidden) return;
    try {
      const r = await fetch(poll.dataset.poll, {
        cache: "no-store",
        redirect: "error",
      });
      const next = r.ok && (await r.text());
      // Compare without the ticking age, so screen readers hear changes and not seconds.
      const still = (s) => s.replace(/[\d.]+[smhd]( \d+[smhd])? ago/g, "");
      const t = document.createElement("div");
      t.innerHTML = next || "";
      if (
        next &&
        still(t.innerHTML) !== still(poll.innerHTML) &&
        !poll.contains(document.activeElement)
      )
        poll.innerHTML = next;
    } catch {
      // Keep the current view until the next poll succeeds.
    }
  }, 3000);
const pictures = document.querySelectorAll("canvas[data-machine]");
if (pictures.length) {
  const s = document.createElement("script");
  s.src = "/art.js";
  s.onload = () => {
    for (const el of pictures)
      drawMachine(
        el,
        el.dataset.machine,
        el.dataset.state,
        Number(el.dataset.waiting || 0),
      );
  };
  document.head.append(s);
}
