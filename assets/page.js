// Runs inside the rendered page: marks the current chapter and moves between chapters with j and k.
const sections = [...document.querySelectorAll("section")];
const links = [...document.querySelectorAll("nav a")];

function current() {
  return sections.findLastIndex((section) => section.getBoundingClientRect().top < 80);
}

function mark() {
  const index = current();
  links.forEach((link, i) => {
    link.toggleAttribute("aria-current", i === index);
  });
}

document.addEventListener("scroll", mark, { passive: true });
document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const step = { j: 1, k: -1 }[event.key];
  if (step) sections[current() + step]?.scrollIntoView();
});
mark();
