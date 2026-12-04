'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const formatNumber = n => Math.round(Number(n) || 0).toLocaleString('ru-RU');
// Цены в валюте показываем с копейками/центами, без округления до целого
const formatPrice = (n, currencyCode) => (Number(n) || 0).toLocaleString('ru-RU', {
  minimumFractionDigits: currencyCode === 'RUB' ? 0 : 2,
  maximumFractionDigits: 2,
});

// ---------- Связь с сервером ----------
class ApiFail extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const options = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch('/api' + path, options);
  } catch {
    throw new ApiFail(0, 'Сервер недоступен. Запустите его и откройте сайт по адресу http://localhost:8000');
  }
  let data = null;
  try { data = await response.json(); } catch { /* пустой ответ */ }
  if (!response.ok) {
    const detail = data && data.detail;
    const message = typeof detail === 'string' ? detail : (detail && detail.message) || 'Ошибка запроса';
    throw new ApiFail(response.status, message, detail && typeof detail === 'object' ? detail : null);
  }
  return data;
}

// Текущий пользователь и корзина хранятся на сервере, здесь только их копия для страницы
let currentUser = null;
let cartState = { items: [], total: 0 };

const isLoggedIn = () => Boolean(currentUser);
const askToLogin = message => document.dispatchEvent(new CustomEvent('auth:open', { detail: { message } }));

const updateCartBadge = () => {
  const count = cartState.items.reduce((sum, item) => sum + Number(item.qty || 0), 0);
  $$('.cart-count').forEach(el => { el.textContent = count; });
};

async function refreshCart() {
  cartState = { items: [], total: 0 };
  if (currentUser) {
    try { cartState = await api('/cart'); } catch { /* корзина останется пустой */ }
  }
  updateCartBadge();
}

async function loadSession() {
  try {
    currentUser = (await api('/me')).user;
  } catch {
    currentUser = null;
  }
  await refreshCart();
}

// ---------- Каталог из базы данных ----------
const escapeHtml = value => String(value).replace(/[&<>"']/g, ch => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
));

const productCard = (p, level) => `<article class="card" data-cat="${escapeHtml(p.category)}" data-price="${p.price}" data-name="${escapeHtml(p.name)}">
  <a href="product-${p.id}.html"><img src="${escapeHtml(p.image)}" alt="${escapeHtml(p.name)}" loading="lazy"></a>
  <h${level}><a href="product-${p.id}.html">${escapeHtml(p.name)}</a></h${level}>
  <p class="muted">${escapeHtml(p.category_name)}</p>
  <p class="price" data-rub="${p.price}">${formatNumber(p.price)} ₽</p>${level === 2 ? `
  <a class="card-btn" href="product-${p.id}.html">СМОТРЕТЬ</a>` : ''}
</article>`;

async function loadProducts() {
  const catalogList = $('#catalog-list');
  const featuredList = $('#featured-list');
  if (!catalogList && !featuredList) return;
  try {
    const products = await api('/products');
    if (catalogList) catalogList.innerHTML = products.map(p => productCard(p, 2)).join('');
    if (featuredList) featuredList.innerHTML = products.filter(p => p.featured).map(p => productCard(p, 3)).join('');
  } catch (error) {
    // без сервера остаётся каталог, записанный в самой странице
    console.warn('Каталог не загружен с сервера:', error.message);
  }
}

async function hydrateProduct() {
  const addBtn = $('#add');
  if (!addBtn) return;
  try {
    const p = await api('/products/' + addBtn.dataset.id);
    $('h1').textContent = p.name;
    const category = $$('.product .muted').find(el => el.textContent.startsWith('Категория'));
    if (category) category.textContent = `Категория: ${p.category_name}`;
    const price = $('.price.big');
    price.dataset.rub = p.price;
    price.textContent = `${formatNumber(p.price)} ₽`;
    if (price.nextElementSibling && price.nextElementSibling.tagName === 'P') price.nextElementSibling.textContent = p.description;
    const specs = $('.product ul');
    if (specs) specs.innerHTML = p.specs.map(s => `<li>${escapeHtml(s)}</li>`).join('');
    addBtn.dataset.name = p.name;
    addBtn.dataset.price = p.price;
    document.title = `${p.name} — ROMANOV STORE`;
  } catch { /* остаются данные из страницы */ }
}

// ---------- Корзина доступна только после входа ----------
function applyAuthState() {
  const logged = isLoggedIn();
  $$('.cart-icon, .cart-link').forEach(el => { el.hidden = !logged; });
  const content = $('#cart-content');
  const gate = $('#cart-gate');
  if (content && gate) {
    content.hidden = !logged;
    gate.hidden = logged;
  }
}

function initProduct() {
  const addBtn = $('#add');
  if (!addBtn) return;
  addBtn.addEventListener('click', async () => {
    if (!isLoggedIn()) { askToLogin('Войдите, чтобы добавить товар в корзину.'); return; }
    const size = $('#size')?.value || '48 (L)';
    const added = $('#added');
    const say = text => {
      if (!added) return;
      added.textContent = text;
      added.classList.add('is-visible');
      setTimeout(() => added.classList.remove('is-visible'), 2400);
    };
    try {
      cartState = await api('/cart', { method: 'POST', body: { product_id: Number(addBtn.dataset.id), size, qty: 1 } });
      updateCartBadge();
      say(`Добавлено · ${size}`);
    } catch (error) {
      if (error.status === 401) {
        currentUser = null;
        applyAuthState();
        askToLogin('Сессия закончилась. Войдите снова.');
      } else {
        say(error.message);
      }
    }
  });

  const find = $('#find');
  if (!find) return;
  find.addEventListener('click', () => {
    const chest = Number($('#chest')?.value);
    const result = $('#size-result');
    const rows = $$('#size-table tbody tr');
    rows.forEach(row => row.classList.remove('hl'));
    if (!chest) { result.textContent = 'Введите обхват в сантиметрах.'; return; }
    const row = rows.find(r => chest >= Number(r.dataset.min) && chest <= Number(r.dataset.max));
    if (!row) { result.textContent = 'Такого диапазона нет. Напишите нам — подскажем размер.'; return; }
    row.classList.add('hl');
    const ru = row.cells[0].textContent.trim();
    const intl = row.cells[1].textContent.trim();
    result.textContent = `Вам подойдёт размер ${ru} (${intl}).`;
    $('#size').value = `${ru} (${intl})`;
    $('#size').dispatchEvent(new Event('change'));
  });
}

function initCart() {
  const body = $('#cart-body');
  if (!body) return;
  const totalEl = $('#cart-total');
  const status = $('#checkout-status');

  const render = () => {
    const items = cartState.items;
    body.innerHTML = '';
    if (!items.length) {
      body.innerHTML = '<tr><td colspan="6" class="empty-cart">Корзина пока пуста.</td></tr>';
    }
    items.forEach(item => {
      const tr = document.createElement('tr');
      [item.name, item.size, item.qty, `${formatNumber(item.price)} ₽`, `${formatNumber(item.price * item.qty)} ₽`].forEach(value => {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      });
      const action = document.createElement('td');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'link-btn';
      remove.textContent = 'Убрать';
      remove.addEventListener('click', async () => {
        try {
          cartState = await api('/cart/' + item.id, { method: 'DELETE' });
        } catch (error) {
          status.textContent = error.message;
        }
        updateCartBadge();
        render();
      });
      action.append(remove);
      tr.append(action);
      body.append(tr);
    });
    if (totalEl) totalEl.textContent = `${formatNumber(cartState.total)} ₽`;
    updateCartBadge();
  };

  $('#clear-cart')?.addEventListener('click', async () => {
    try { cartState = await api('/cart', { method: 'DELETE' }); } catch (error) { status.textContent = error.message; }
    render();
  });

  $('#checkout')?.addEventListener('click', async () => {
    if (!cartState.items.length) { status.textContent = 'Добавьте товар в корзину перед оформлением.'; return; }
    try {
      const order = await api('/orders', { method: 'POST' });
      await refreshCart();
      render();
      status.textContent = `Заказ №${order.order_id} оформлен на сумму ${formatNumber(order.total)} ₽.`;
    } catch (error) {
      status.textContent = error.message;
    }
  });

  render();
}

function initCatalog() {
  const list = $('#catalog-list');
  if (!list) return;

  const cards = [...list.children];
  const rates = { RUB: 1, USD: 0, EUR: 0 };
  const symbols = { RUB: '₽', USD: '$', EUR: '€' };
  const search = $('#catalog-search');
  const sort = $('#catalog-sort');
  const currency = $('#currency-select');
  const currencyStatus = $('#currency-status');
  let activeCategory = '';

  const apply = () => {
    const query = (search?.value || '').trim().toLowerCase();
    const sortValue = sort?.value || '';

    const sorters = {
      asc: (a, b) => Number(a.dataset.price) - Number(b.dataset.price),
      desc: (a, b) => Number(b.dataset.price) - Number(a.dataset.price),
      name: (a, b) => a.dataset.name.localeCompare(b.dataset.name, 'ru'),
      '': (a, b) => cards.indexOf(a) - cards.indexOf(b)
    };

    let shown = 0;

    cards.forEach(card => {
      const matchesCategory = !activeCategory || card.dataset.cat === activeCategory;
      const matchesSearch = !query || card.dataset.name.toLowerCase().includes(query);
      card.hidden = !(matchesCategory && matchesSearch);

      if (!card.hidden) {
        shown++;
      }
    });

    [...cards]
      .sort(sorters[sortValue] || sorters[''])
      .forEach(card => list.append(card));

    const count = $('#count');
    if (count) {
      count.textContent = shown
        ? `Показано товаров: ${shown}`
        : 'Ничего не найдено';
    }
  };

  const showPrices = currencyCode => {
    const rate = rates[currencyCode];

    if (!rate) {
      return;
    }

    $$('.price[data-rub]').forEach(el => {
      const rub = Number(el.dataset.rub);
      el.textContent = `${formatPrice(rub * rate, currencyCode)} ${symbols[currencyCode]}`;
    });
  };

  const loadCurrencyRates = async () => {
    if (currencyStatus) {
      currencyStatus.textContent = 'Загрузка курсов ЦБ РФ…';
    }

    try {
      const response = await fetch('https://www.cbr-xml-daily.ru/daily_json.js', {
        cache: 'no-store'
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.json();

      rates.USD = Number(data.Valute.USD.Nominal) / Number(data.Valute.USD.Value);
      rates.EUR = Number(data.Valute.EUR.Nominal) / Number(data.Valute.EUR.Value);

      showPrices(currency?.value || 'RUB');

      if (currencyStatus) {
        const date = data.Date
          ? new Date(data.Date).toLocaleDateString('ru-RU')
          : 'сегодня';

        currencyStatus.textContent = `Курсы ЦБ РФ · ${date}`;
      }
    } catch (error) {
      console.warn('Не удалось получить курсы валют:', error);

      if (currencyStatus) {
        currencyStatus.textContent = 'Курсы валют временно недоступны';
      }
    }
  };

  $$('.category-link').forEach(button => {
    button.addEventListener('click', () => {
      activeCategory = button.dataset.category || '';

      $$('.category-link').forEach(item => {
        item.classList.toggle('is-active', item === button);
      });

      apply();
    });
  });

  search?.addEventListener('input', apply);
  sort?.addEventListener('change', apply);

  currency?.addEventListener('change', () => {
    showPrices(currency.value);
  });

  showPrices('RUB');
  apply();
  loadCurrencyRates();
}

function initFeedback() {
  const form = $('#feedback');
  if (!form) return;
  const status = $('#form-status');
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!form.checkValidity()) {
      status.className = 'error';
      status.textContent = 'Проверьте заполнение формы.';
      form.reportValidity();
      return;
    }
    const { name, email, msg } = form.elements;
    try {
      await api('/feedback', { method: 'POST', body: { name: name.value, email: email.value, message: msg.value } });
      status.className = 'success';
      status.textContent = `Спасибо, ${name.value}! Сообщение сохранено.`;
      form.reset();
    } catch (error) {
      status.className = 'error';
      status.textContent = error.message;
    }
  });
}


function initProductGallery() {
  $$('[data-gallery]').forEach(gallery => {
    const main = $('.gallery-main-image', gallery);
    const mainButton = $('.gallery-main', gallery);
    const thumbs = $$('.gallery-thumb', gallery);
    if (!main || !thumbs.length) return;

    let currentIndex = 0;

    const setView = index => {
      currentIndex = (index + thumbs.length) % thumbs.length;
      const thumb = thumbs[currentIndex];
      const image = $('img', thumb);
      if (!image) return;
      main.src = image.src;
      main.alt = image.alt;
      thumbs.forEach((item, i) => item.classList.toggle('is-active', i === currentIndex));
    };

    thumbs.forEach((thumb, index) => {
      thumb.addEventListener('click', () => setView(index));
    });

    mainButton?.addEventListener('click', () => {
      const overlay = document.createElement('div');
      overlay.className = 'gallery-lightbox';
      overlay.innerHTML = `
        <button class="gallery-close" type="button" aria-label="Закрыть">×</button>
        <button class="gallery-prev" type="button" aria-label="Предыдущий ракурс">←</button>
        <img src="${main.src}" alt="${main.alt}">
        <button class="gallery-next" type="button" aria-label="Следующий ракурс">→</button>
      `;

      const lightboxImage = $('img', overlay);
      const close = () => overlay.remove();
      const updateLightbox = () => {
        lightboxImage.src = main.src;
        lightboxImage.alt = main.alt;
      };

      $('.gallery-close', overlay).addEventListener('click', close);
      $('.gallery-prev', overlay).addEventListener('click', event => {
        event.stopPropagation();
        setView(currentIndex - 1);
        updateLightbox();
      });
      $('.gallery-next', overlay).addEventListener('click', event => {
        event.stopPropagation();
        setView(currentIndex + 1);
        updateLightbox();
      });

      overlay.addEventListener('click', event => {
        if (event.target === overlay) close();
      });

      const onKey = event => {
        if (!document.body.contains(overlay)) {
          document.removeEventListener('keydown', onKey);
          return;
        }
        if (event.key === 'Escape') close();
        if (event.key === 'ArrowLeft') {
          setView(currentIndex - 1);
          updateLightbox();
        }
        if (event.key === 'ArrowRight') {
          setView(currentIndex + 1);
          updateLightbox();
        }
      };

      document.addEventListener('keydown', onKey);
      document.body.append(overlay);
    });
  });
}

// ---------- Вход и регистрация (проверка на сервере) ----------
const validators = {
  login: v => /^[A-Za-z0-9_]{3,20}$/.test(v) ? '' : 'Логин: 3–20 символов, латиница, цифры и _',
  email: v => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) ? '' : 'Введите корректный адрес почты',
  password: v => {
    if (v.length < 8) return 'Пароль не короче 8 символов';
    if (!/[a-zа-я]/.test(v) || !/[A-ZА-Я]/.test(v) || !/\d/.test(v)) return 'Нужны строчная, заглавная буква и цифра';
    return '';
  },
};

const EYE_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 4.2-.9"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

const authField = (id, label, type, extra = '') => {
  const toggle = type === 'password'
    ? `<button class="pass-toggle" type="button" aria-label="Показать пароль" aria-pressed="false">${EYE_ICON}</button>`
    : '';
  return `<div class="field">
    <label for="${id}">${label}</label>
    <div class="input-wrap">
      <input id="${id}" name="${id}" type="${type}" ${extra}>
      ${toggle}
    </div>
    <span class="field-error" id="${id}-err" aria-live="polite"></span>
  </div>`;
};

function buildAuthDialog() {
  const dialog = document.createElement('dialog');
  dialog.className = 'auth';
  dialog.setAttribute('aria-labelledby', 'auth-title');
  dialog.innerHTML = `
    <button class="auth-close" type="button" aria-label="Закрыть">×</button>
    <h2 id="auth-title">Вход</h2>
    <div class="auth-tabs">
      <button type="button" data-view="login" class="is-active">Вход</button>
      <button type="button" data-view="register">Регистрация</button>
    </div>
    <form id="login-form" novalidate>
      ${authField('li-login', 'Логин или почта', 'text', 'autocomplete="username"')}
      ${authField('li-pass', 'Пароль', 'password', 'autocomplete="current-password"')}
      <p class="auth-msg" id="login-msg" aria-live="polite"></p>
      <button class="auth-submit" type="submit">Войти</button>
    </form>
    <form id="register-form" novalidate hidden>
      ${authField('rg-login', 'Логин', 'text', 'autocomplete="username"')}
      ${authField('rg-email', 'Почта', 'email', 'autocomplete="email"')}
      ${authField('rg-pass', 'Пароль', 'password', 'autocomplete="new-password"')}
      ${authField('rg-pass2', 'Повторите пароль', 'password', 'autocomplete="new-password"')}
      <p class="auth-msg" id="register-msg" aria-live="polite"></p>
      <button class="auth-submit" type="submit">Зарегистрироваться</button>
    </form>
    <form id="verify-form" novalidate hidden>
      <p class="auth-hint" id="verify-hint"></p>
      ${authField('vf-code', 'Код из письма', 'text', 'inputmode="numeric" maxlength="6" autocomplete="one-time-code"')}
      <p class="auth-msg" id="verify-msg" aria-live="polite"></p>
      <button class="auth-submit" type="submit">Подтвердить</button>
      <button class="auth-link" type="button" id="verify-resend">Отправить код ещё раз</button>
    </form>
    <div id="profile-box" hidden>
      <p id="profile-text"></p>
      <button class="auth-submit" type="button" id="logout-btn">Выйти</button>
    </div>`;
  document.body.append(dialog);
  return dialog;
}

function initAuth() {
  const openBtn = $('#login-open');
  if (!openBtn) return;
  const dialog = buildAuthDialog();
  const views = {
    login: $('#login-form', dialog),
    register: $('#register-form', dialog),
    verify: $('#verify-form', dialog),
    profile: $('#profile-box', dialog),
  };
  const titles = { login: 'Вход', register: 'Регистрация', verify: 'Подтверждение почты', profile: 'Профиль' };
  let pendingLogin = ''; // логин пользователя, который ждёт подтверждения почты

  const refreshButton = () => {
    const name = currentUser ? currentUser.login : '';
    $('.login-label', openBtn).textContent = name || 'Войти';
    openBtn.setAttribute('aria-label', name ? `Профиль: ${name}` : 'Войти');
    applyAuthState();
  };
  const show = name => {
    Object.entries(views).forEach(([key, el]) => { el.hidden = key !== name; });
    $('.auth-tabs', dialog).hidden = !(name === 'login' || name === 'register');
    $$('.auth-tabs button', dialog).forEach(b => b.classList.toggle('is-active', b.dataset.view === name));
    $('#auth-title', dialog).textContent = titles[name];
    const first = views[name].querySelector('input:not([type=checkbox]), button');
    if (first) first.focus();
  };
  const setError = (id, message) => {
    const input = $('#' + id, dialog);
    $('#' + id + '-err', dialog).textContent = message;
    input.setAttribute('aria-invalid', message ? 'true' : 'false');
    return !message;
  };
  const check = (id, rule) => setError(id, rule($('#' + id, dialog).value.trim()));
  const showMessage = (id, text, kind = '') => {
    const el = $('#' + id, dialog);
    el.className = 'auth-msg' + (kind ? ' ' + kind : '');
    el.textContent = text;
  };
  const signIn = async user => {
    currentUser = user;
    await refreshCart();
    refreshButton();
    dialog.close();
  };
  const startVerify = info => {
    pendingLogin = info.login;
    $('#verify-hint', dialog).textContent =
      `Мы отправили код на ${info.email}. Демо-режим: письмо не уходит, ваш код — ${info.demo_code}.`;
    $('#vf-code', dialog).value = '';
    setError('vf-code', '');
    showMessage('verify-msg', '');
    show('verify');
  };

  openBtn.addEventListener('click', () => {
    if (currentUser) {
      $('#profile-text', dialog).textContent = `Вы вошли как ${currentUser.login}.`;
      show('profile');
    } else {
      showMessage('login-msg', '');
      show('login');
    }
    dialog.showModal();
  });
  document.addEventListener('auth:open', e => {
    if (isLoggedIn()) return;
    showMessage('login-msg', (e.detail && e.detail.message) || '', 'info');
    show('login');
    if (!dialog.open) dialog.showModal();
  });
  $('#cart-login')?.addEventListener('click', () => askToLogin('Войдите, чтобы открыть корзину.'));
  $('.auth-close', dialog).addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  $$('.auth-tabs button', dialog).forEach(b => b.addEventListener('click', () => show(b.dataset.view)));
  dialog.addEventListener('click', e => {
    const toggle = e.target.closest('.pass-toggle');
    if (!toggle) return;
    const input = $('input', toggle.parentElement);
    const visible = input.type === 'password';
    input.type = visible ? 'text' : 'password';
    toggle.innerHTML = visible ? EYE_OFF_ICON : EYE_ICON;
    toggle.setAttribute('aria-pressed', String(visible));
    toggle.setAttribute('aria-label', visible ? 'Скрыть пароль' : 'Показать пароль');
    input.focus();
  });

  // подсказки при вводе
  [['rg-login', validators.login], ['rg-email', validators.email], ['rg-pass', validators.password]]
    .forEach(([id, rule]) => $('#' + id, dialog).addEventListener('blur', () => check(id, rule)));
  $('#rg-pass2', dialog).addEventListener('blur', () =>
    setError('rg-pass2', $('#rg-pass2', dialog).value === $('#rg-pass', dialog).value ? '' : 'Пароли не совпадают'));

  // вход
  views.login.addEventListener('submit', async e => {
    e.preventDefault();
    showMessage('login-msg', '');
    const okLogin = setError('li-login', $('#li-login', dialog).value.trim() ? '' : 'Введите логин или почту');
    const okPass = setError('li-pass', $('#li-pass', dialog).value ? '' : 'Введите пароль');
    if (!okLogin || !okPass) return;
    try {
      const user = await api('/login', {
        method: 'POST',
        body: { login: $('#li-login', dialog).value.trim(), password: $('#li-pass', dialog).value },
      });
      await signIn(user);
    } catch (error) {
      if (error.data && error.data.need_verify) { startVerify(error.data); return; }
      showMessage('login-msg', error.message);
    }
  });

  // регистрация
  views.register.addEventListener('submit', async e => {
    e.preventDefault();
    showMessage('register-msg', '');
    const ok = [
      check('rg-login', validators.login),
      check('rg-email', validators.email),
      check('rg-pass', validators.password),
      setError('rg-pass2', $('#rg-pass2', dialog).value === $('#rg-pass', dialog).value ? '' : 'Пароли не совпадают'),
    ].every(Boolean);
    if (!ok) return;
    try {
      const info = await api('/register', {
        method: 'POST',
        body: {
          login: $('#rg-login', dialog).value.trim(),
          email: $('#rg-email', dialog).value.trim(),
          password: $('#rg-pass', dialog).value,
        },
      });
      startVerify(info);
    } catch (error) {
      showMessage('register-msg', error.message);
    }
  });

  // подтверждение почты
  views.verify.addEventListener('submit', async e => {
    e.preventDefault();
    const code = $('#vf-code', dialog).value.trim();
    if (!/^\d{6}$/.test(code)) { setError('vf-code', 'Введите 6 цифр'); return; }
    try {
      const user = await api('/verify', { method: 'POST', body: { login: pendingLogin, code } });
      await signIn(user);
    } catch (error) {
      setError('vf-code', error.message);
    }
  });
  $('#verify-resend', dialog).addEventListener('click', async () => {
    try {
      startVerify(await api('/resend', { method: 'POST', body: { login: pendingLogin } }));
    } catch (error) {
      showMessage('verify-msg', error.message);
    }
  });

  $('#logout-btn', dialog).addEventListener('click', async () => {
    try { await api('/logout', { method: 'POST' }); } catch { /* всё равно выходим на странице */ }
    currentUser = null;
    await refreshCart();
    refreshButton();
    dialog.close();
  });
  refreshButton();
}

// ---------- Выпадающие списки ----------
// Системный список открывается поверх поля, поэтому заменяем его своим:
// он раскрывается под полем, а настоящий <select> остаётся скрытым и хранит значение.
function initDropdowns() {
  $$('main select').forEach(select => {
    const wrapper = document.createElement('div');
    wrapper.className = 'dropdown';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dropdown-btn';
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    if (select.getAttribute('aria-label')) button.setAttribute('aria-label', select.getAttribute('aria-label'));
    const list = document.createElement('ul');
    list.className = 'dropdown-list';
    list.setAttribute('role', 'listbox');
    list.hidden = true;

    const options = [...select.options].map(option => {
      const item = document.createElement('li');
      item.setAttribute('role', 'option');
      item.textContent = option.textContent;
      item.dataset.value = option.value;
      list.append(item);
      return item;
    });

    const render = () => {
      const current = select.options[select.selectedIndex];
      button.textContent = current ? current.textContent : '';
      options.forEach(item => item.setAttribute('aria-selected', String(item.dataset.value === select.value)));
    };
    let active = -1;
    const highlight = index => {
      active = Math.max(0, Math.min(options.length - 1, index));
      options.forEach((item, i) => item.classList.toggle('is-active', i === active));
      options[active].scrollIntoView({ block: 'nearest' });
    };
    const open = () => {
      list.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      highlight(select.selectedIndex);
    };
    const close = () => {
      list.hidden = true;
      button.setAttribute('aria-expanded', 'false');
    };
    const choose = index => {
      select.selectedIndex = index;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      close();
      button.focus();
    };

    button.addEventListener('click', () => (list.hidden ? open() : close()));
    list.addEventListener('click', e => {
      const index = options.indexOf(e.target.closest('li'));
      if (index >= 0) choose(index);
    });
    button.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (list.hidden) open();
        else highlight(active + (e.key === 'ArrowDown' ? 1 : -1));
      } else if ((e.key === 'Enter' || e.key === ' ') && !list.hidden) {
        e.preventDefault();
        choose(active);
      } else if (e.key === 'Escape' || e.key === 'Tab') {
        close();
      }
    });
    document.addEventListener('click', e => { if (!wrapper.contains(e.target)) close(); });
    select.addEventListener('change', render);

    select.before(wrapper);
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    wrapper.append(button, list, select);
    render();
  });
}

async function start() {
  await loadSession();
  await loadProducts();
  await hydrateProduct();
  initProductGallery();
  initProduct();
  initCart();
  initCatalog();
  initFeedback();
  initAuth();
  applyAuthState();
  initDropdowns();
}

start();
