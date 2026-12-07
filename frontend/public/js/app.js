(() => {
  const authView = document.querySelector('#auth-view');
  const accountView = document.querySelector('#account-view');
  const loginForm = document.querySelector('#login-form');
  const registerForm = document.querySelector('#register-form');
  const notice = document.querySelector('#notice');
  const csrfMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  let csrfToken = null;

  function showNotice(message, type = 'info') {
    notice.hidden = !message;
    notice.className = `notice notice-${type}`;
    notice.textContent = message || '';
  }

  async function api(path, options = {}) {
    const method = options.method || 'GET';
    const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) };
    if (csrfMethods.has(method) && !headers['x-csrf-token']) {
      if (!csrfToken) {
        const csrfResponse = await fetch('/api/auth/csrf', { credentials: 'same-origin' });
        if (!csrfResponse.ok) throw new Error('Não foi possível preparar a proteção da sessão.');
        csrfToken = (await csrfResponse.json()).csrfToken;
      }
      headers['x-csrf-token'] = csrfToken;
    }
    const response = await fetch(path, { ...options, method, headers, credentials: 'same-origin' });
    const body = response.status === 204 ? null : await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'Não foi possível concluir a operação.');
    return body;
  }

  function renderAccount(user) {
    document.querySelector('#account-name').textContent = user.name;
    document.querySelector('#account-email').textContent = user.email;
    document.querySelector('#account-role').textContent = user.role === 'ADMIN' ? 'Administrador' : 'Comerciante';
    const status = { PENDING: ['Conta pendente', 'A sua conta aguarda ativação administrativa.'], ACTIVE: ['Conta ativa', 'Pode utilizar as operações disponíveis para o seu perfil.'], SUSPENDED: ['Conta suspensa', 'O acesso operacional está temporariamente bloqueado.'] }[user.status];
    const statusElement = document.querySelector('#account-status');
    statusElement.className = `account-status status-${user.status.toLowerCase()}`;
    statusElement.innerHTML = `<strong>${status[0]}</strong><span>${status[1]}</span>`;
    authView.hidden = true;
    accountView.hidden = false;
  }

  function showAuth() {
    csrfToken = null;
    authView.hidden = false;
    accountView.hidden = true;
  }

  async function loadSession() {
    try {
      const { user } = await api('/api/auth/me');
      renderAccount(user);
    } catch {
      showAuth();
    }
  }

  document.querySelectorAll('[data-mode]').forEach((tab) => tab.addEventListener('click', () => {
    const register = tab.dataset.mode === 'register';
    document.querySelectorAll('[data-mode]').forEach((item) => {
      item.classList.toggle('is-active', item === tab);
      item.setAttribute('aria-selected', String(item === tab));
    });
    loginForm.hidden = register;
    registerForm.hidden = !register;
    document.querySelector('#auth-title').textContent = register ? 'Criar conta de comerciante' : 'Entrar na conta';
    showNotice('');
  }));

  loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(loginForm);
    try {
      const { user } = await api('/api/auth/login', { method: 'POST', body: JSON.stringify(Object.fromEntries(form)) });
      showNotice('Sessão iniciada.', 'success');
      renderAccount(user);
    } catch (error) { showNotice(error.message, 'error'); }
  });

  registerForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(registerForm);
    try {
      const { user } = await api('/api/auth/register', { method: 'POST', body: JSON.stringify(Object.fromEntries(form)) });
      showNotice(`Conta criada para ${user.email}. Inicie sessão para consultar o estado.`, 'success');
      document.querySelector('[data-mode="login"]').click();
      document.querySelector('#login-email').value = user.email;
    } catch (error) { showNotice(error.message, 'error'); }
  });

  document.querySelector('#logout-button').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
      showAuth();
      showNotice('Sessão terminada.', 'success');
    } catch (error) { showNotice(error.message, 'error'); }
  });

  loadSession();
})();
