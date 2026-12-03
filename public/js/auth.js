function authForm(formId, endpoint, collect) {
  const form = document.getElementById(formId);
  const msg = document.getElementById('msg');
  const btn = document.getElementById('btn');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.className = 'alert';
    btn.disabled = true;
    const label = btn.textContent;
    btn.innerHTML = '<span class="spin"></span>Please wait…';
    try {
      const r = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collect()) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'Something went wrong');
      location.href = data.user && data.user.role === 'admin' ? '/admin' : '/app';
    } catch (err) {
      msg.textContent = err.message;
      msg.className = 'alert err';
      btn.disabled = false;
      btn.textContent = label;
    }
  });
}
