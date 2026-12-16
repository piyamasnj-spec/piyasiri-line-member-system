export function findMembers(customers, input) {
  const q = input.trim().toLowerCase();
  if (!q) return [];
  const digits = q.replace(/[\s()-]/g, '');
  return customers.filter(c =>
    [c.name, c.code].some(v => String(v || '').toLowerCase().includes(q)) ||
    (digits && String(c.phone || '').replace(/[\s()-]/g, '').includes(digits))
  ).slice(0, 15);
}

export function setupCounter({ api, customers, refresh, expire }) {
  const el = id => document.getElementById(id);
  const search = el('memberLookup'), list = el('matches'), editor = el('adjust');
  const amount = el('manualAmount'), note = el('manualNote'), status = el('receipt');
  let selected, busy = false;
  const fmt = n => Number(n).toLocaleString('th-TH');
  function reset() {
    selected = null;
    search.value = amount.value = note.value = status.textContent = '';
    editor.hidden = true;
    list.replaceChildren();
  }
  function preview() {
    const n = Number(amount.value), before = Number(selected.points);
    const valid = /^[0-9]+$/.test(amount.value) && n > 0 && Number.isSafeInteger(n);
    el('addPoints').disabled = !valid || !Number.isSafeInteger(before + n);
    el('takePoints').disabled = !valid || n > before;
    el('balancePreview').textContent = valid
      ? 'เพิ่มแล้วเหลือ ' + fmt(before+n) + ' คะแนน • ' + (n > before ? 'คะแนนไม่พอหัก' : 'หักแล้วเหลือ ' + fmt(before-n) + ' คะแนน')
      : 'กรอกคะแนนเป็นจำนวนเต็มมากกว่า 0';
  }
  search.oninput = () => {
    const query = search.value;
    reset();
    search.value = query;
    for (const c of findMembers(customers(), query)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn';
      button.textContent = [c.name, c.phone, c.code, fmt(c.points)+' คะแนน'].join(' · ');
      button.onclick = () => {
        selected = c;
        list.replaceChildren();
        el('selectedMember').textContent = button.textContent;
        editor.hidden = false;
        preview();
        amount.focus();
      };
      list.append(button);
    }
    if (query.trim() && !list.childElementCount) list.textContent = 'ไม่พบสมาชิก ลองค้นหาด้วยเบอร์โทรหรือรหัสสมาชิก';
  };
  amount.oninput = preview;
  async function submit(direction) {
    if (busy || !selected) return;
    const points = Number(amount.value), add = direction === 'add';
    const after = Number(selected.points) + (add ? points : -points);
    const label = add ? 'เพิ่ม' : 'หัก';
    if (!confirm(label+' '+fmt(points)+' คะแนน ให้ '+selected.name+' · '+selected.phone+
        '\n'+fmt(selected.points)+' → '+fmt(after)+' คะแนน\n'+note.value.trim())) return;
    busy = search.disabled = editor.disabled = true;
    status.textContent = 'กำลังบันทึก…';
    try {
      const result = await api.mutate('admin-operations', {
        action: 'manual', id: selected.id, direction, points, note: note.value.trim()
      }, { admin: true, scope: 'admin' });
      const name = selected.name;
      selected.points = result.totalPoints;
      reset();
      status.textContent = (result.replayed ? 'บันทึกไว้แล้ว ' : 'บันทึกสำเร็จ ') + name + ' · ' +
        fmt(result.before)+' → '+fmt(result.totalPoints)+' คะแนน' +
        (result.notified === false ? ' • แจ้ง LINE ไม่สำเร็จ' : '');
      try { await refresh(); } catch { status.textContent += ' • กรุณาโหลดข้อมูลใหม่'; }
    } catch (e) {
      if (e.status === 401) { reset(); expire(); return; }
      status.textContent = e.message === 'insufficient_points' ? 'คะแนนไม่พอหัก กรุณาโหลดข้อมูลใหม่'
        : e.status < 500 ? 'บันทึกไม่ได้ กรุณาตรวจข้อมูลและเข้าสู่ระบบใหม่'
        : 'ยังไม่ทราบผล กรุณาลองซ้ำด้วยข้อมูลเดิม';
    } finally {
      busy = search.disabled = editor.disabled = false;
      if (!selected) search.focus();
    }
  }
  el('addPoints').onclick = () => submit('add');
  el('takePoints').onclick = () => submit('deduct');
  return reset;
}
