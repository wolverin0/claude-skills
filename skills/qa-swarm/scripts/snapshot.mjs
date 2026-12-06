export async function snapshot(page) {
  return page.evaluate(() => {
    const visible = (e) =>
      Boolean(e.getClientRects().length) && getComputedStyle(e).visibility !== 'hidden';
    const clip = (s) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return {
      title: document.title.slice(0, 100),
      overflow: document.documentElement.scrollWidth > innerWidth + 2,
      links: [...document.querySelectorAll('a[href]')]
        .filter(visible)
        .slice(0, 301)
        .map((a) => a.href),
      elements: [
        ...document.querySelectorAll(
          'button,[role="button"],input,textarea,select,dialog,[role="dialog"],[role="tab"],[role="checkbox"],details',
        ),
      ]
        .filter(visible)
        .slice(0, 301)
        .map((e) => ({
          kind: e.getAttribute('role') || e.tagName.toLowerCase(),
          label: clip(
            e.getAttribute('aria-label') ||
              e.labels?.[0]?.textContent ||
              (e.matches('button,[role="button"],[role="tab"]') ? e.textContent : '') ||
              e.getAttribute('placeholder'),
          ),
          disabled: e.matches(':disabled,[aria-disabled=true]'),
        })),
    };
  });
}
