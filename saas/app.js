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
    } catch {}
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
