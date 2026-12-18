function closeMenus(except) {
  document.querySelectorAll('.site-nav__group').forEach((group) => {
    if (group !== except) {
      group.querySelector('.site-nav__menu')?.setAttribute('hidden', '');
      group.querySelector('.site-nav__trigger')?.setAttribute('aria-expanded', 'false');
    }
  });
}

function initializeMenus() {
  document.querySelectorAll('.site-nav__trigger').forEach((trigger) => {
    trigger.addEventListener('click', () => {
      const group = trigger.closest('.site-nav__group');
      const menu = group?.querySelector('.site-nav__menu');
      if (!group || !menu) return;
      const open = trigger.getAttribute('aria-expanded') === 'true';
      closeMenus(open ? null : group);
      trigger.setAttribute('aria-expanded', String(!open));
      menu.toggleAttribute('hidden', open);
    });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const open = document.querySelector('.site-nav__trigger[aria-expanded="true"]');
    closeMenus(null);
    open?.focus();
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest?.('.site-nav__group')) closeMenus(null);
  });

  const currentPage = window.location.pathname.split('/').pop() || 'index.html';
  document.querySelectorAll('.site-nav__menu a').forEach((link) => {
    const href = link.getAttribute('href') || '';
    const hrefBase = href.split('#')[0].split('?')[0];
    if (hrefBase === currentPage && !href.includes('#')) {
      link.setAttribute('aria-current', 'page');
    }
  });
}

async function loadPartial(target, path) {
  const host = typeof target === 'string' ? document.querySelector(target) : target;
  if (!host || !path) return;
  try {
    const response = await fetch(path, { cache: 'no-cache' });
    if (response.ok) {
      host.innerHTML = await response.text();
    }
  } catch {
    // Keep documentation readable when partials are opened without a server.
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  const jobs = [];
  document.querySelectorAll('[data-include]').forEach((element) => {
    jobs.push(loadPartial(element, element.getAttribute('data-include')));
  });
  await Promise.all(jobs);
  initializeMenus();
});
