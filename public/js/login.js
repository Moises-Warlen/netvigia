(() => {
  const form = document.getElementById('loginForm');
  const errorBox = document.getElementById('loginError');
  const btn = document.getElementById('loginBtn');

  if (!form) return;

  // A dica de senha inicial só aparece no próprio PC e enquanto a senha padrão não foi trocada
  fetch('/api/auth/first-run')
    .then((r) => r.json())
    .then((d) => {
      if (!d.firstRun) return;
      document.getElementById('firstRunHint')?.classList.remove('hidden');
      document.getElementById('loginNote')?.classList.add('hidden');
    })
    .catch(() => {});

  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.classList.remove('hidden');
  }

  function showChangeForm(currentPassword) {
    const changeForm = document.getElementById('changeForm');
    const changeBtn = document.getElementById('changeBtn');
    form.style.display = 'none';
    document.getElementById('firstRunHint')?.classList.add('hidden');
    changeForm.classList.remove('hidden');
    document.getElementById('newPassword').focus();
    changeForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorBox.classList.add('hidden');
      const newPassword = document.getElementById('newPassword').value;
      if (newPassword !== document.getElementById('newPassword2').value) {
        showError('As duas senhas não são iguais.');
        return;
      }
      changeBtn.disabled = true;
      try {
        const res = await fetch('/api/auth/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ currentPassword, newPassword }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Não foi possível trocar a senha.');
        window.location.href = '/';
      } catch (err) {
        showError(err.message);
        changeBtn.disabled = false;
      }
    });
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorBox.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = 'Autenticando...';

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('username').value.trim(),
          password: document.getElementById('password').value,
          remember: document.getElementById('remember').checked,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Falha na autenticação.');
      }
      if (data.user && data.user.mustChangePassword) {
        showChangeForm(document.getElementById('password').value);
        return;
      }
      window.location.href = '/';
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Entrar no NVR';
    }
  });
})();
