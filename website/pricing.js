/* Niuma Bot — Open Source & Enterprise page: mobile navigation and FAQ accordion. */
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

  const menuBtn = $('#mobile-menu-btn');
  const navPills = $('#nav-pills');
  menuBtn?.addEventListener('click', () => {
    const open = navPills?.classList.toggle('mobile-open');
    menuBtn.setAttribute('aria-expanded', String(Boolean(open)));
  });
  $$('#nav-pills a').forEach((a) => a.addEventListener('click', () => navPills?.classList.remove('mobile-open')));

  $$('.faq-q').forEach((btn) =>
    btn.addEventListener('click', () => {
      const item = btn.closest('.faq-item');
      const open = item?.classList.toggle('open');
      btn.setAttribute('aria-expanded', String(Boolean(open)));
    }),
  );
})();
