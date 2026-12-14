/* ═══════════════════════════════════════════════════════════
   SISTEMA CLÍNICO UNIFICADO v1.5 — renderer.js
   Prontuário Psicológico + Agenda Clínica + Financeiro + Recibos + Encaminhamento Psiquiátrico
   ═══════════════════════════════════════════════════════════ */
const ipcRenderer = (typeof require !== 'undefined') ? require('electron').ipcRenderer : window.webApi;

// ══ ESTADO GLOBAL ══════════════════════════════════════════
let usuarioLogado = null;
let pacienteAtual = null;
let anamneseAtual = null;
let evolucoesCache = [];
let autosaveTimer  = null;

// ══ AGENDA: estado por usuário ══════════════════════════════
const AGD_CFG_PADRAO = { clinic: '', prof: '', logo: '', waMsg: '', bdayMsg: '' };
let agdPacs  = [];
let agdApts  = [];
let agdCfg   = { ...AGD_CFG_PADRAO };
let agdDate  = new Date();
let agdMonthRef = new Date(agdDate.getFullYear(), agdDate.getMonth(), 1);
let agdSelPat = null;
let agdInit  = false;
let agdRuntimeTimer = null;
let agdPersistTimer = null;
let notifiedIds = new Set();
let agdProfessionals = [];
let dynamicQuestionsCache = { paciente: [], anamnese: [] };
let dynamicAnswerStore = { paciente: {}, anamnese: {} };
let dynamicConfigContext = 'paciente';
let dynamicConfigEditingId = null;

const ROLE_LABELS = {
  admin: 'Administrador geral',
  user: 'Profissional',
  recepcao: 'Recepção'
};

function getRoleLabel(role) {
  return ROLE_LABELS[role] || 'Usuário';
}

function isReceptionUser(user = usuarioLogado) {
  return user?.role === 'recepcao';
}

function canAccessClinicalArea(user = usuarioLogado) {
  return !!user && user.role !== 'recepcao';
}

function agdResolveProfessional(apt) {
  const profId = String(apt?.professionalId || '');
  const found = agdProfessionals.find(item => String(item.id) === profId);
  return found || (profId ? { id: profId, nome: apt?.professionalName || `Profissional` } : null);
}

function agdGetProfessionalName(apt) {
  return String(agdResolveProfessional(apt)?.nome || apt?.professionalName || '').trim();
}

function agdGetVisibleApts() {
  const list = Array.isArray(agdApts) ? agdApts : [];
  if (!usuarioLogado?.cloudId) return [];
  if (isReceptionUser()) return list;
  return list.filter(a => String(a.professionalId || usuarioLogado.cloudId) === String(usuarioLogado.cloudId));
}

function agdReminderKey(apt) {
  return `${apt.id}::${apt.date}::${apt.time}`;
}

function agdSyncReminderCache() {
  const validKeys = new Set(
    agdGetVisibleApts()
      .filter(a => a && a.id && a.date && a.time && a.status !== 'cancelled')
      .map(agdReminderKey)
  );
  notifiedIds = new Set([...notifiedIds].filter(key => validKeys.has(key)));
  agdWriteNotifiedCache();
}

function agdDiffMinutes(apt, now = new Date()) {
  if (!apt?.date || !apt?.time) return Number.POSITIVE_INFINITY;
  const [h, m] = String(apt.time).split(':').map(Number);
  const when = new Date(`${apt.date}T00:00:00`);
  when.setHours(h || 0, m || 0, 0, 0);
  return Math.round((when - now) / 60000);
}

async function agdPushDesktopNotification(titulo, mensagem) {
  try {
    const res = await ipcRenderer.invoke('mostrar-notificacao', { titulo, mensagem });
    if (res?.success) return true;
  } catch (err) {
    console.error('Falha na notificação nativa:', err);
  }
  try {
    if (typeof Notification !== 'undefined') {
      if (Notification.permission === 'granted') {
        new Notification(titulo, { body: mensagem, silent: false });
        return true;
      }
      if (Notification.permission === 'default') {
        const permissao = await Notification.requestPermission();
        if (permissao === 'granted') {
          new Notification(titulo, { body: mensagem, silent: false });
          return true;
        }
      }
    }
  } catch (err) {
    console.error('Falha no fallback da notificação:', err);
  }
  return false;
}

async function agdCheckUpcomingReminders() {
  const visibleApts = agdGetVisibleApts();
  if (!usuarioLogado?.cloudId || !visibleApts.length) return;
  const now = new Date();
  const proximas = visibleApts
    .filter(a => a.status !== 'cancelled')
    .map(a => ({ apt: a, diff: agdDiffMinutes(a, now) }))
    .filter(item => item.diff >= 0 && item.diff <= 15 && !notifiedIds.has(agdReminderKey(item.apt)))
    .sort((a, b) => a.diff - b.diff);

  for (const item of proximas) {
    const apt = item.apt;
    const paciente = agdGetPat(apt);
    const mins = item.diff;
    const titulo = mins === 0
      ? `Consulta agora • ${paciente.name}`
      : `Consulta em ${mins} min • ${paciente.name}`;
    const mensagem = `${apt.date.split('-').reverse().join('/')} às ${apt.time}${apt.obs ? ` · ${apt.obs}` : ''}`;
    notifiedIds.add(agdReminderKey(apt));
    agdWriteNotifiedCache();
    agdToast('w', '🔔 Lembrete de consulta', `${paciente.name} às ${apt.time} (${mins === 0 ? 'agora' : `em ${mins} min`}).`);
    await agdPushDesktopNotification(titulo, mensagem);
  }
}

function agdDefaultCfg() {
  return { ...AGD_CFG_PADRAO };
}

function agdStorageKey(type, userId = null) {
  const legacy = { pacs: 'clinicPacs', apts: 'clinicApts', cfg: 'clinicCfg', notified: 'notifiedIds' };
  return userId ? `clinic:${userId}:${type}` : legacy[type];
}

function agdSafeParse(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function agdNormalizeCfg(cfg) {
  return cfg && typeof cfg === 'object' ? { ...agdDefaultCfg(), ...cfg } : agdDefaultCfg();
}

function agdReadStored(type, userId = null) {
  const fallback = type === 'cfg' ? agdDefaultCfg() : [];
  const parsed = agdSafeParse(localStorage.getItem(agdStorageKey(type, userId)), fallback);
  if (type === 'cfg') return agdNormalizeCfg(parsed);
  return Array.isArray(parsed) ? parsed : [];
}

function agdReadNotified(userId = null) {
  const parsed = agdSafeParse(sessionStorage.getItem(agdStorageKey('notified', userId)), []);
  return new Set(Array.isArray(parsed) ? parsed : []);
}

function agdWriteCache() {
  if (!usuarioLogado?.cloudId) return;
  localStorage.setItem(agdStorageKey('pacs', usuarioLogado.cloudId), JSON.stringify(agdPacs));
  localStorage.setItem(agdStorageKey('apts', usuarioLogado.cloudId), JSON.stringify(agdApts));
  localStorage.setItem(agdStorageKey('cfg', usuarioLogado.cloudId), JSON.stringify(agdCfg));
}

function agdWriteNotifiedCache() {
  if (!usuarioLogado?.cloudId) return;
  sessionStorage.setItem(agdStorageKey('notified', usuarioLogado.cloudId), JSON.stringify([...notifiedIds]));
}

async function agdPersistNow() {
  if (agdPersistTimer) {
    clearTimeout(agdPersistTimer);
    agdPersistTimer = null;
  }
  if (!usuarioLogado?.cloudId) return;
  agdWriteCache();
  try {
    const res = await ipcRenderer.invoke('salvar-agenda', { pacs: agdPacs, apts: agdApts, cfg: agdCfg });
    if (!res?.success) console.error('Erro ao salvar agenda:', res?.message || 'Falha desconhecida');
  } catch (err) {
    console.error('Erro ao persistir agenda:', err);
  }
}

function agdSchedulePersist() {
  if (!usuarioLogado?.cloudId) return;
  agdWriteCache();
  if (agdPersistTimer) clearTimeout(agdPersistTimer);
  agdPersistTimer = setTimeout(() => {
    agdPersistTimer = null;
    agdPersistNow();
  }, 150);
}

function saveAgdPacs() { agdSchedulePersist(); }
function saveAgdApts() { agdSchedulePersist(); }
function saveAgdCfg()  { agdSchedulePersist(); }

function agdApplyState(agenda = {}) {
  agdPacs = Array.isArray(agenda.pacs) ? agenda.pacs : [];
  agdApts = Array.isArray(agenda.apts) ? agenda.apts : [];
  agdCfg  = agdNormalizeCfg(agenda.cfg);
  agdProfessionals = Array.isArray(agenda.professionals) ? agenda.professionals : agdProfessionals;
  agdSelPat = null;
  notifiedIds = agdReadNotified(usuarioLogado?.cloudId || null);
  agdRefreshProfessionalSelector();
  agdSyncReminderCache();
}

function agdHasMeaningfulData(agenda = {}) {
  const cfg = agdNormalizeCfg(agenda.cfg);
  return (Array.isArray(agenda.pacs) && agenda.pacs.length > 0)
    || (Array.isArray(agenda.apts) && agenda.apts.length > 0)
    || Object.values(cfg).some(v => String(v || '').trim() !== '');
}

function agdResetState() {
  if (agdPersistTimer) { clearTimeout(agdPersistTimer); agdPersistTimer = null; }
  if (agdRuntimeTimer) { clearInterval(agdRuntimeTimer); agdRuntimeTimer = null; }
  agdPacs = [];
  agdApts = [];
  agdCfg = agdDefaultCfg();
  agdSelPat = null;
  agdInit = false;
  notifiedIds = new Set();
}

async function agdLoadForLoggedUser() {
  if (!usuarioLogado?.cloudId) {
    agdResetState();
    return;
  }

  const userAgenda = {
    pacs: agdReadStored('pacs', usuarioLogado.cloudId),
    apts: agdReadStored('apts', usuarioLogado.cloudId),
    cfg: agdReadStored('cfg', usuarioLogado.cloudId)
  };

  let finalAgenda = userAgenda;

  try {
    const res = await ipcRenderer.invoke('obter-agenda');
    if (res?.success && res.agenda && agdHasMeaningfulData(res.agenda)) {
      finalAgenda = res.agenda;
    } else if (!agdHasMeaningfulData(userAgenda) && usuarioLogado.role === 'admin') {
      finalAgenda = {
        pacs: agdReadStored('pacs'),
        apts: agdReadStored('apts'),
        cfg: agdReadStored('cfg')
      };
    }
  } catch (err) {
    console.error('Erro ao carregar agenda:', err);
    if (!agdHasMeaningfulData(userAgenda) && usuarioLogado.role === 'admin') {
      finalAgenda = {
        pacs: agdReadStored('pacs'),
        apts: agdReadStored('apts'),
        cfg: agdReadStored('cfg')
      };
    }
  }

  agdApplyState(finalAgenda);
  agdWriteCache();
  // Não espera o salvamento na nuvem para liberar a tela: os dados já estão em memória.
  agdPersistNow();
}

async function carregarProfissionaisAgenda() {
  try {
    const profissionais = await ipcRenderer.invoke('listar-profissionais-agenda');
    agdProfessionals = Array.isArray(profissionais) ? profissionais : [];
  } catch (err) {
    console.error('Erro ao carregar profissionais da agenda:', err);
    agdProfessionals = [];
  }
  agdRefreshProfessionalSelector();
  atualizarProfissionaisCadastroPaciente();
}

function agdRefreshProfessionalSelector(selectedId = '') {
  const wrap = document.getElementById('aptProfessionalWrap');
  const select = document.getElementById('aptProfessional');
  if (!wrap || !select) return;
  const desired = String(selectedId || select.value || '');
  if (isReceptionUser()) {
    wrap.style.display = 'block';
    const professionals = agdProfessionals.filter(item => item.role !== 'recepcao');
    select.innerHTML = '<option value="">Selecione o profissional</option>' + professionals.map(item => `<option value="${item.id}">${esc(item.nome || item.usuario || `Profissional ${item.id}`)}</option>`).join('');
    select.value = professionals.some(item => String(item.id) === desired) ? desired : '';
    return;
  }
  wrap.style.display = 'none';
  const selfId = String(usuarioLogado?.cloudId || '');
  select.innerHTML = selfId ? `<option value="${selfId}">${esc(usuarioLogado?.nome || 'Profissional')}</option>` : '<option value="">Selecione o profissional</option>';
  select.value = selfId;
}

// ══ FINANCEIRO — cache de pacientes ════════════════════════
let finPacientesList = [];

// ══ INICIALIZAÇÃO ══════════════════════════════════════════
document.addEventListener('DOMContentLoaded', () => {
  setupFormListeners();
  setupCheckboxGroups();
  aplicarMascaras();
  ativarValidacaoCPFAoVivo('cpf', 'cpf-aviso');
  ativarValidacaoCPFAoVivo('pmCpf', 'pmCpf-aviso');
  // Definir data padrão para filtro financeiro (mês atual)
  const agora = new Date();
  const mesAtual = `${agora.getFullYear()}-${String(agora.getMonth()+1).padStart(2,'0')}`;
  const elFin = document.getElementById('fin-mes-filtro');
  if (elFin) elFin.value = mesAtual;
  // Data padrão recibo
  const elRecData = document.getElementById('recibo-data');
  if (elRecData) elRecData.value = agora.toISOString().slice(0,10);

  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }

});

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

// ══ LOGIN ══════════════════════════════════════════════════
function mostrarTelaRegistro() {
  document.getElementById('form-login').style.display = 'none';
  document.getElementById('link-criar-clinica').style.display = 'none';
  document.getElementById('form-registro').style.display = 'block';
  document.getElementById('link-voltar-login').style.display = 'block';
}

function mostrarTelaLogin() {
  document.getElementById('form-registro').style.display = 'none';
  document.getElementById('link-voltar-login').style.display = 'none';
  document.getElementById('registro-sucesso').style.display = 'none';
  document.getElementById('form-login').style.display = 'block';
  document.getElementById('link-criar-clinica').style.display = 'block';
}

document.getElementById('form-registro').addEventListener('submit', async (e) => {
  e.preventDefault();
  const nomeClinica = document.getElementById('registro-clinica').value.trim();
  const nomeAdmin = document.getElementById('registro-nome').value.trim();
  const email = document.getElementById('registro-email').value.trim();
  const senha = document.getElementById('registro-senha').value;
  const senhaConfirma = document.getElementById('registro-senha-confirma').value;
  const errDiv = document.getElementById('registro-erro');
  const okDiv = document.getElementById('registro-sucesso');
  errDiv.style.display = 'none';
  okDiv.style.display = 'none';

  if (!nomeClinica || !nomeAdmin || !email || !senha) {
    errDiv.textContent = 'Preencha todos os campos.'; errDiv.style.display = 'block'; return;
  }
  if (!isValidEmail(email)) {
    errDiv.textContent = 'Informe um e-mail válido.'; errDiv.style.display = 'block'; return;
  }
  if (senha.length < 6) {
    errDiv.textContent = 'A senha precisa ter pelo menos 6 caracteres.'; errDiv.style.display = 'block'; return;
  }
  if (senha !== senhaConfirma) {
    errDiv.textContent = 'As senhas não coincidem.'; errDiv.style.display = 'block'; return;
  }

  alternarBotaoCarregando('btn-criar-clinica', true);
  try {
    const res = await ipcRenderer.invoke('registrar-clinica', { nomeClinica, nomeAdmin, email, senha });
    if (!res.success) {
      errDiv.textContent = res.message || 'Não foi possível criar a clínica.';
      errDiv.style.display = 'block';
      return;
    }
    okDiv.textContent = 'Clínica criada com sucesso! Faça login para começar.';
    okDiv.style.display = 'block';
    document.getElementById('login-usuario').value = email;
    document.getElementById('form-registro').reset();
    setTimeout(() => { mostrarTelaLogin(); document.getElementById('login-senha').focus(); }, 1800);
  } catch (err) {
    errDiv.textContent = err.message || 'Erro ao criar clínica.';
    errDiv.style.display = 'block';
  } finally {
    alternarBotaoCarregando('btn-criar-clinica', false);
  }
});

// ── Spinner genérico, para qualquer botão do sistema (não só o login) ──────
// Uso: iniciarCarregamentoBotao(btnEl) antes da ação assíncrona,
//      pararCarregamentoBotao(btnEl) depois (sempre, mesmo em caso de erro).
function iniciarCarregamentoBotao(btn) {
  if (!btn || btn.dataset.carregando === '1') return;
  btn.dataset.carregando = '1';
  btn.dataset.htmlOriginal = btn.innerHTML;
  btn.innerHTML = `<span class="mini-spinner"></span>${btn.dataset.textoCarregando || 'Aguarde...'}`;
}
function pararCarregamentoBotao(btn) {
  if (!btn || btn.dataset.carregando !== '1') return;
  btn.innerHTML = btn.dataset.htmlOriginal || btn.innerHTML;
  delete btn.dataset.carregando;
  delete btn.dataset.htmlOriginal;
}
// Facilita: executa uma função assíncrona já cuidando de ligar/desligar o spinner sozinho.
async function comBotaoCarregando(btn, tarefaAsync) {
  iniciarCarregamentoBotao(btn);
  try {
    return await tarefaAsync();
  } finally {
    pararCarregamentoBotao(btn);
  }
}

function alternarBotaoCarregando(btnId, carregando) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  const texto = btn.querySelector('.btn-login-texto');
  const spinner = btn.querySelector('.btn-login-spinner');
  btn.disabled = carregando;
  if (texto) texto.classList.toggle('hidden', carregando);
  if (spinner) spinner.classList.toggle('hidden', !carregando);
}

document.getElementById('form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('login-usuario').value.trim();
  const senha = document.getElementById('login-senha').value;
  const errDiv = document.getElementById('login-erro');
  errDiv.style.display = 'none';
  if (!email || !senha) { errDiv.textContent = 'Preencha e-mail e senha.'; errDiv.style.display = 'block'; return; }
  if (!isValidEmail(email)) { errDiv.textContent = 'Informe um e-mail válido.'; errDiv.style.display = 'block'; return; }
  alternarBotaoCarregando('btn-login-entrar', true);
  const res = await ipcRenderer.invoke('login', { email, senha });
  alternarBotaoCarregando('btn-login-entrar', false);
  if (!res.success) {
    errDiv.textContent = res.message;
    errDiv.style.display = 'block';
    document.getElementById('login-senha').value = '';
    return;
  }
  usuarioLogado = res.usuario;
  aplicarPermissoes(usuarioLogado);
  document.getElementById('tela-login').style.display = 'none';
  document.getElementById('app').style.display = 'flex';
  document.getElementById('sidebar-usuario').textContent = '👤 ' + usuarioLogado.nome;
  const roleEl = document.getElementById('sidebar-role');
  if (roleEl) roleEl.textContent = getRoleLabel(usuarioLogado.role);
  // Perfis com acesso clínico entram direto na tela "Hoje" (a recepção segue para a agenda, abaixo).
  if (canAccessClinicalArea()) showSection('agenda-hoje', document.getElementById('menu-agenda-hoje'));

  // A agenda é desenhada assim que ela e os profissionais carregam,
  // sem esperar pacientes, financeiro, usuários ou logo.
  const tarefaAgenda = Promise.all([agdLoadForLoggedUser(), carregarProfissionaisAgenda()])
    .then(() => agdInitIfNeeded());
  const tarefas = [tarefaAgenda, carregarLogoSidebar()];
  if (canAccessClinicalArea()) {
    tarefas.push((async () => { await carregarPacientes(); await carregarPacientesFinanceiro(); })());
  }
  if (usuarioLogado.role === 'admin') tarefas.push(listarUsuarios());
  await Promise.all(tarefas);

  if (canAccessClinicalArea()) {
    iniciarAutosave();
  } else {
    navegarPara('agenda-view', document.getElementById('menu-agenda'));
  }
  verificarAtualizacaoDisponivel();
});

async function verificarAtualizacaoDisponivel() {
  try {
    const res = await ipcRenderer.invoke('verificar-atualizacao');
    if (!res?.temAtualizacao) return;
    const banner = document.getElementById('banner-atualizacao');
    const texto = document.getElementById('banner-atualizacao-texto');
    if (texto) texto.textContent = `🚀 Nova versão disponível (${res.versaoDisponivel}) — você está usando a ${res.versaoInstalada}.`;
    if (banner) { banner.dataset.urlDownload = res.urlDownload || ''; banner.classList.remove('hidden'); }
  } catch (err) {
    console.error('Erro ao verificar atualização:', err);
  }
}

function baixarAtualizacao() {
  const banner = document.getElementById('banner-atualizacao');
  const url = banner?.dataset.urlDownload;
  if (!url) { alert('Link de download não configurado ainda.'); return; }
  abrirLinkExterno(url);
}

// ══ LOGOUT ═════════════════════════════════════════════════
async function fazerLogout() {
  if (!confirm('Deseja sair do sistema?')) return;
  agdPersistNow().catch(() => {});
  ipcRenderer.invoke('logout').catch(() => {});
  pararAutosave();
  if (modoAtendimentoAtivo) sairModoAtendimento();
  try { Object.keys(sessionStorage).filter(k => k.startsWith('rascunho_evolucao_')).forEach(k => sessionStorage.removeItem(k)); } catch {}
  usuarioLogado = null; pacienteAtual = null; anamneseAtual = null;
  agdResetState();
  aplicarPermissoes(null);
  document.getElementById('app').style.display = 'none';
  document.getElementById('tela-login').style.display = 'flex';
  document.getElementById('login-senha').value = '';
  document.getElementById('login-usuario').value = '';
  document.getElementById('login-erro').style.display = 'none';
  const roleEl = document.getElementById('sidebar-role');
  if (roleEl) roleEl.textContent = '';
}

// ══ AUTOSAVE ════════════════════════════════════════════════
function iniciarAutosave() {
  pararAutosave();
  autosaveTimer = setInterval(async () => {
    if (!pacienteAtual) return;
    await salvarAnamneseSilencioso();
    mostrarNotificacaoAutosave();
  }, 20 * 60 * 1000);
}
function pararAutosave() {
  if (autosaveTimer) { clearInterval(autosaveTimer); autosaveTimer = null; }
}
async function salvarAnamneseSilencioso() {
  const pacienteId = document.getElementById('anamnese-paciente-id').value;
  const anamneseId = document.getElementById('anamnese-id').value;
  if (!pacienteId) return;
  const cognitivas = Array.from(document.getElementById('cog-group').querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value).join(', ');
  const afetivos   = Array.from(document.getElementById('afet-group').querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value).join(', ');
  const anamnese = coletarDadosAnamnese(pacienteId, cognitivas, afetivos);
  try {
    if (anamneseId) {
      await ipcRenderer.invoke('atualizar-anamnese', anamneseId, anamnese);
    } else {
      const result = await ipcRenderer.invoke('salvar-anamnese', anamnese);
      document.getElementById('anamnese-id').value = result.id;
    }
  } catch (err) { console.error('Autosave falhou:', err); }
}
function mostrarNotificacaoAutosave() {
  let notif = document.getElementById('autosave-notif');
  if (!notif) {
    notif = document.createElement('div'); notif.id = 'autosave-notif'; notif.className = 'autosave-notif';
    document.body.appendChild(notif);
  }
  const hora = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  notif.textContent = `💾 Salvo automaticamente às ${hora}`;
  notif.classList.add('show');
  setTimeout(() => notif.classList.remove('show'), 3500);
}

// ══ MODAL ALTERAR SENHA ════════════════════════════════════
function abrirModalSenha() {
  ['senha-atual','senha-nova','senha-confirmar'].forEach(id => document.getElementById(id).value = '');
  ['senha-erro','senha-sucesso'].forEach(id => document.getElementById(id).style.display = 'none');
  document.getElementById('modal-senha').style.display = 'flex';
}
function fecharModalSenha() { document.getElementById('modal-senha').style.display = 'none'; }
document.getElementById('modal-senha').addEventListener('click', (e) => {
  if (e.target === document.getElementById('modal-senha')) fecharModalSenha();
});
document.getElementById('form-alterar-senha').addEventListener('submit', async (e) => {
  e.preventDefault();
  const senhaAtual = document.getElementById('senha-atual').value;
  const novaSenha  = document.getElementById('senha-nova').value;
  const confirmar  = document.getElementById('senha-confirmar').value;
  const errDiv = document.getElementById('senha-erro');
  const sucDiv = document.getElementById('senha-sucesso');
  errDiv.style.display = 'none'; sucDiv.style.display = 'none';
  if (novaSenha.length < 6) { errDiv.textContent = 'A nova senha deve ter pelo menos 6 caracteres.'; errDiv.style.display = 'block'; return; }
  if (novaSenha !== confirmar) { errDiv.textContent = 'A nova senha e a confirmação não coincidem.'; errDiv.style.display = 'block'; return; }
  const res = await ipcRenderer.invoke('alterar-senha', { usuarioId: usuarioLogado.id, senhaAtual, novaSenha });
  if (!res.success) { errDiv.textContent = res.message; errDiv.style.display = 'block'; return; }
  sucDiv.textContent = '✅ Senha alterada com sucesso!'; sucDiv.style.display = 'block';
  ['senha-atual','senha-nova','senha-confirmar'].forEach(id => document.getElementById(id).value = '');
  setTimeout(fecharModalSenha, 1800);
});

// ══ NAVEGAÇÃO ══════════════════════════════════════════════
function showSection(sectionId, menuEl) {
  if (sectionId !== 'anamnese-paciente' && modoAtendimentoAtivo) sairModoAtendimento();
  const receptionAllowedSections = new Set(['agenda-view', 'novo-paciente']);
  if (isReceptionUser() && !receptionAllowedSections.has(sectionId)) {
    sectionId = 'agenda-view';
    menuEl = document.getElementById('menu-agenda');
  }
  document.querySelectorAll('.content-section').forEach(s => s.classList.remove('active'));
  const target = document.getElementById(sectionId);
  if (target) target.classList.add('active');
  if (menuEl) {
    document.querySelectorAll('.menu-item').forEach(m => m.classList.remove('active'));
    menuEl.classList.add('active');
  }
  const mc = document.querySelector('.main-content');
  if (mc) mc.scrollTop = 0;
  if (sectionId === 'configuracoes') carregarConfiguracoes();
  if (sectionId === 'novo-paciente') {
    const ownerInput = document.getElementById('paciente-owner-user-id');
    if (ownerInput && !ownerInput.value && usuarioLogado?.id && !isReceptionUser()) ownerInput.value = String(usuarioLogado.id);
    carregarPerguntasDinamicasPaciente(dynamicGetOwnerUserIdForPatientForm(), dynamicAnswerStore.paciente);
  }
  if (sectionId === 'agenda-view') {
    agdLoadForLoggedUser().then(() => {
      agdSyncCalendarToSelected();
      renderMonthCalendar();
      agdRenderAgdDay();
    });
  }
}

function navegarPara(sectionId, el) { showSection(sectionId, el); }

// ══ TABS ═══════════════════════════════════════════════════
function showTab(tabId, btnEl) {
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  const tab = document.getElementById(tabId);
  if (tab) tab.classList.add('active');
  if (btnEl) btnEl.classList.add('active');
  if (tabId === 'tab-evolucao' && pacienteAtual) carregarEvolucoes(pacienteAtual.id);
}

// ══ PERGUNTAS DINÂMICAS ═════════════════════════════════════
function dynamicParseJson(raw, fallback = {}) {
  if (raw && typeof raw === 'object') return raw;
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

const DYNAMIC_CATEGORY_PRESETS = {
  paciente: [
    'Dados Pessoais',
    'Contato e Endereço',
    'Informações Complementares',
    'Financeiro'
  ],
  anamnese: [
    'Queixa Principal',
    'Aspectos Cognitivos',
    'Aspectos Afetivo-Emocionais',
    'Psicomotricidade e Hábitos',
    'Histórico de Saúde',
    'Histórico Familiar',
    'Hábitos e Vícios',
    'Sono',
    'Relacionamentos e Comportamento',
    'Encerramento da Sessão'
  ]
};

function dynamicPopulateCategorySelect(categoriaAtual) {
  const select = document.getElementById('dynamic-question-category-select');
  if (!select) return;
  const presets = DYNAMIC_CATEGORY_PRESETS[dynamicConfigContext] || [];
  const custom = categoriaAtual && !presets.includes(categoriaAtual) ? categoriaAtual : '';
  select.innerHTML = presets.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('')
    + `<option value="__outro__">Outra seção (personalizada)...</option>`;
  if (custom) {
    select.value = '__outro__';
  } else if (categoriaAtual && presets.includes(categoriaAtual)) {
    select.value = categoriaAtual;
  } else {
    select.value = presets[0] || '__outro__';
  }
  dynamicOnCategoryPresetChange(custom);
}

function dynamicOnCategoryPresetChange(prefillCustom) {
  const select = document.getElementById('dynamic-question-category-select');
  const textInput = document.getElementById('dynamic-question-category');
  if (!select || !textInput) return;
  if (select.value === '__outro__') {
    textInput.classList.remove('hidden');
    if (prefillCustom) textInput.value = prefillCustom;
    else if (!textInput.value) textInput.value = '';
  } else {
    textInput.classList.add('hidden');
    textInput.value = select.value;
  }
}

function dynamicNormalizeQuestions(questions = []) {
  return Array.isArray(questions) ? questions
    .map(q => ({
      ...q,
      id: String(q.id),
      categoria: String(q.categoria || 'Geral').trim() || 'Geral',
      pergunta: String(q.pergunta || '').trim(),
      tipo: ['text', 'textarea', 'select', 'boolean'].includes(String(q.tipo || '').toLowerCase()) ? String(q.tipo).toLowerCase() : 'textarea',
      opcoes: String(q.opcoes || ''),
      obrigatoria: Number(q.obrigatoria || 0),
      ordem: Number(q.ordem || 0)
    }))
    .filter(q => q.id && q.id !== 'undefined' && q.id !== 'null' && q.pergunta)
    : [];
}

function dynamicGetOwnerUserIdForPatientForm() {
  const hidden = document.getElementById('paciente-owner-user-id');
  if (hidden?.value) return Number(hidden.value);
  if (isReceptionUser()) {
    return Number(document.getElementById('paciente-profissional')?.value || 0) || null;
  }
  return Number(usuarioLogado?.id || 0) || null;
}

async function carregarPerguntasDinamicasContexto(contexto, userId = null) {
  try {
    const perguntas = await ipcRenderer.invoke('listar-perguntas-dinamicas', { contexto, userId: userId || undefined });
    const normalized = dynamicNormalizeQuestions(Array.isArray(perguntas) ? perguntas : []);
    dynamicQuestionsCache[contexto] = normalized;
    return normalized;
  } catch (err) {
    console.error(`Erro ao carregar perguntas dinâmicas (${contexto}):`, err);
    dynamicQuestionsCache[contexto] = [];
    return [];
  }
}

function dynamicParseOptions(raw) {
  return String(raw || '')
    .split(/\n|,/g)
    .map(item => item.trim())
    .filter(Boolean);
}

function dynamicGetInputHtml(contexto, question, value) {
  const safeValue = value == null ? '' : String(value);
  const inputId = `dyn-${contexto}-${question.id}`;
  const requiredAttr = Number(question.obrigatoria) ? 'required' : '';
  if (question.tipo === 'text') {
    return `<input type="text" id="${inputId}" class="dynamic-question-input" data-context="${contexto}" data-question-id="${question.id}" value="${esc(safeValue)}" ${requiredAttr}>`;
  }
  if (question.tipo === 'boolean') {
    return `<select id="${inputId}" class="dynamic-question-input" data-context="${contexto}" data-question-id="${question.id}" ${requiredAttr}>
      <option value="">Selecione</option>
      <option value="Sim" ${safeValue === 'Sim' ? 'selected' : ''}>Sim</option>
      <option value="Não" ${safeValue === 'Não' ? 'selected' : ''}>Não</option>
    </select>`;
  }
  if (question.tipo === 'select') {
    const options = dynamicParseOptions(question.opcoes);
    return `<select id="${inputId}" class="dynamic-question-input" data-context="${contexto}" data-question-id="${question.id}" ${requiredAttr}>
      <option value="">Selecione</option>
      ${options.map(option => `<option value="${esc(option)}" ${safeValue === option ? 'selected' : ''}>${esc(option)}</option>`).join('')}
    </select>`;
  }
  return `<textarea id="${inputId}" class="dynamic-question-input" data-context="${contexto}" data-question-id="${question.id}" rows="3" ${requiredAttr}>${esc(safeValue)}</textarea>`;
}

function renderizarPerguntasDinamicas(contexto, perguntas = [], respostas = {}) {
  const container = document.getElementById(`dynamic-${contexto}-questions`);
  const card = document.getElementById(`dynamic-${contexto}-card`);
  if (!container || !card) return;

  const normalizedQuestions = dynamicNormalizeQuestions(perguntas);
  dynamicQuestionsCache[contexto] = normalizedQuestions;
  dynamicAnswerStore[contexto] = { ...(respostas || {}) };

  if (!normalizedQuestions.length) {
    card.style.display = 'block';
    container.innerHTML = `<div class="dynamic-empty-state">Nenhuma pergunta dinâmica ativa foi cadastrada para ${contexto === 'paciente' ? 'o cadastro do paciente' : 'a anamnese'}.</div>`;
    return;
  }

  const grouped = normalizedQuestions.reduce((acc, question) => {
    const key = question.categoria || 'Geral';
    if (!acc[key]) acc[key] = [];
    acc[key].push(question);
    return acc;
  }, {});

  container.innerHTML = Object.entries(grouped).map(([categoria, items]) => `
    <div class="dynamic-category-block">
      <div class="dynamic-category-title">${esc(categoria)}</div>
      <div class="dynamic-question-grid">
        ${items.map(question => {
          const value = dynamicAnswerStore[contexto]?.[String(question.id)] ?? '';
          const fullWidth = question.tipo === 'textarea';
          return `<div class="dynamic-question-item ${fullWidth ? 'full' : ''}">
            <label for="dyn-${contexto}-${question.id}">${esc(question.pergunta)}${Number(question.obrigatoria) ? '<span class="dynamic-required-badge">Obrigatória</span>' : ''}</label>
            ${dynamicGetInputHtml(contexto, question, value)}
          </div>`;
        }).join('')}
      </div>
    </div>
  `).join('');
}

function coletarRespostasDinamicas(contexto) {
  const merged = { ...(dynamicAnswerStore[contexto] || {}) };
  document.querySelectorAll(`.dynamic-question-input[data-context="${contexto}"]`).forEach(input => {
    const questionId = String(input.dataset.questionId || '').trim();
    if (!questionId) return;
    merged[questionId] = String(input.value || '');
  });
  dynamicAnswerStore[contexto] = merged;
  return merged;
}

async function carregarPerguntasDinamicasPaciente(userId = null, answers = {}) {
  const ownerUserId = Number(userId || dynamicGetOwnerUserIdForPatientForm() || 0) || null;
  const perguntas = await carregarPerguntasDinamicasContexto('paciente', ownerUserId);
  renderizarPerguntasDinamicas('paciente', perguntas, answers || {});
}

async function carregarPerguntasDinamicasAnamnese(userId = null, answers = {}) {
  const ownerUserId = Number(userId || pacienteAtual?.usuario_id || usuarioLogado?.id || 0) || null;
  const perguntas = await carregarPerguntasDinamicasContexto('anamnese', ownerUserId);
  renderizarPerguntasDinamicas('anamnese', perguntas, answers || {});
}

async function atualizarPerguntasDinamicasVisiveis() {
  await carregarPerguntasDinamicasPaciente(dynamicGetOwnerUserIdForPatientForm(), dynamicAnswerStore.paciente || {});
  if (pacienteAtual?.id) {
    await carregarPerguntasDinamicasAnamnese(pacienteAtual.usuario_id, dynamicAnswerStore.anamnese || {});
  }
}

function handleProfessionalChangeForPatientForm() {
  const ownerInput = document.getElementById('paciente-owner-user-id');
  const patientId = document.getElementById('paciente-id')?.value;
  const selectedId = document.getElementById('paciente-profissional')?.value || '';
  if (ownerInput && !patientId) ownerInput.value = selectedId;
  if (!patientId) {
    dynamicAnswerStore.paciente = {};
    carregarPerguntasDinamicasPaciente(selectedId || null, {});
  }
}

function toggleDynamicOptionsField() {
  const wrap = document.getElementById('dynamic-question-options-wrap');
  const type = document.getElementById('dynamic-question-type')?.value || 'textarea';
  if (!wrap) return;
  wrap.classList.toggle('hidden', type !== 'select');
}

function atualizarTabsPerguntasDinamicas() {
  document.querySelectorAll('.dynamic-config-tab').forEach(tab => tab.classList.remove('active'));
  const active = document.getElementById(`dynamic-config-tab-${dynamicConfigContext}`);
  if (active) active.classList.add('active');
}

function cancelarEdicaoPerguntaDinamica() {
  dynamicConfigEditingId = null;
  const form = document.getElementById('form-dynamic-question');
  if (form) form.reset();
  const idInput = document.getElementById('dynamic-question-id');
  if (idInput) idInput.value = '';
  const categoryInput = document.getElementById('dynamic-question-category');
  if (categoryInput) categoryInput.value = '';
  dynamicPopulateCategorySelect('');
  const orderInput = document.getElementById('dynamic-question-order');
  if (orderInput) orderInput.value = '0';
  const typeInput = document.getElementById('dynamic-question-type');
  if (typeInput) typeInput.value = 'textarea';
  const requiredInput = document.getElementById('dynamic-question-required');
  if (requiredInput) requiredInput.value = '0';
  toggleDynamicOptionsField();
}

function renderizarListaPerguntasDinamicasConfiguracao(perguntas = []) {
  const container = document.getElementById('dynamic-questions-list');
  if (!container) return;
  if (!perguntas.length) {
    container.innerHTML = `<div class="dynamic-empty-state">Nenhuma pergunta dinâmica cadastrada neste contexto ainda.</div>`;
    return;
  }
  container.innerHTML = perguntas.map(question => `
    <div class="dynamic-config-item">
      <div class="dynamic-config-item-main">
        <div class="dynamic-config-item-title">${esc(question.pergunta)}</div>
        <div class="dynamic-config-item-meta">
          <span class="dynamic-config-chip">${esc(question.categoria || 'Geral')}</span>
          <span>Tipo: ${question.tipo === 'textarea' ? 'Texto longo' : question.tipo === 'text' ? 'Texto curto' : question.tipo === 'boolean' ? 'Sim / Não' : 'Lista'}</span>
          <span>Ordem: ${Number(question.ordem || 0)}</span>
          ${Number(question.obrigatoria) ? '<span>Obrigatória</span>' : '<span>Opcional</span>'}
        </div>
      </div>
      <div class="dynamic-config-actions">
        <button type="button" class="btn btn-warn btn-sm" onclick="editarPerguntaDinamica('${question.id}')">✏️ Editar</button>
        <button type="button" class="btn btn-danger btn-sm" onclick="excluirPerguntaDinamica('${question.id}')">🗑️ Excluir</button>
      </div>
    </div>
  `).join('');
}

async function carregarPerguntasDinamicasConfiguracao(contexto = dynamicConfigContext) {
  dynamicConfigContext = contexto;
  atualizarTabsPerguntasDinamicas();
  const perguntas = await carregarPerguntasDinamicasContexto(contexto);
  renderizarListaPerguntasDinamicasConfiguracao(perguntas);
}

function alternarContextoPerguntasDinamicas(contexto) {
  dynamicConfigContext = contexto;
  cancelarEdicaoPerguntaDinamica();
  carregarPerguntasDinamicasConfiguracao(contexto);
}

function editarPerguntaDinamica(id) {
  const question = (dynamicQuestionsCache[dynamicConfigContext] || []).find(item => String(item.id) === String(id));
  if (!question) return;
  dynamicConfigEditingId = String(id);
  document.getElementById('dynamic-question-id').value = String(question.id);
  document.getElementById('dynamic-question-category').value = question.categoria || '';
  dynamicPopulateCategorySelect(question.categoria || '');
  document.getElementById('dynamic-question-order').value = Number(question.ordem || 0);
  document.getElementById('dynamic-question-label').value = question.pergunta || '';
  document.getElementById('dynamic-question-type').value = question.tipo || 'textarea';
  document.getElementById('dynamic-question-required').value = Number(question.obrigatoria || 0) ? '1' : '0';
  document.getElementById('dynamic-question-options').value = question.opcoes || '';
  toggleDynamicOptionsField();
}

async function excluirPerguntaDinamica(id) {
  if (!confirm('Deseja remover esta pergunta dinâmica? Ela deixará de aparecer nos formulários e no PDF, mas as respostas antigas serão preservadas.')) return;
  try {
    await ipcRenderer.invoke('excluir-pergunta-dinamica', String(id));
    if (dynamicConfigEditingId === String(id)) cancelarEdicaoPerguntaDinamica();
    await carregarPerguntasDinamicasConfiguracao(dynamicConfigContext);
    await atualizarPerguntasDinamicasVisiveis();
    agdToast('s', '✅ Pergunta dinâmica removida', 'As respostas históricas foram preservadas no banco de dados.');
  } catch (err) {
    console.error('Erro ao excluir pergunta dinâmica:', err);
    alert(err.message || 'Erro ao excluir pergunta dinâmica.');
  }
}

async function salvarPerguntaDinamicaConfig(e) {
  e.preventDefault();
  const payload = {
    id: dynamicConfigEditingId || document.getElementById('dynamic-question-id').value || undefined,
    contexto: dynamicConfigContext,
    categoria: document.getElementById('dynamic-question-category').value.trim() || 'Geral',
    pergunta: document.getElementById('dynamic-question-label').value.trim(),
    tipo: document.getElementById('dynamic-question-type').value,
    opcoes: document.getElementById('dynamic-question-options').value.trim(),
    obrigatoria: Number(document.getElementById('dynamic-question-required').value || 0),
    ordem: Number(document.getElementById('dynamic-question-order').value || 0)
  };
  if (!payload.pergunta) {
    alert('Informe o texto da pergunta dinâmica.');
    return;
  }
  if (payload.tipo === 'select' && !payload.opcoes) {
    alert('Informe pelo menos uma opção para o tipo Lista de opções.');
    return;
  }
  try {
    await ipcRenderer.invoke('salvar-pergunta-dinamica', payload);
    cancelarEdicaoPerguntaDinamica();
    await carregarPerguntasDinamicasConfiguracao(dynamicConfigContext);
    await atualizarPerguntasDinamicasVisiveis();
    agdToast('s', '✅ Pergunta dinâmica salva', 'O formulário foi atualizado automaticamente.');
  } catch (err) {
    console.error('Erro ao salvar pergunta dinâmica:', err);
    alert(err.message || 'Erro ao salvar pergunta dinâmica.');
  }
}

// ══ PACIENTES – PRONTUÁRIO ═════════════════════════════════
let _pacientesCacheData = null;
let _pacientesCacheTime = 0;
function invalidarCachePacientes() { _pacientesCacheData = null; }
async function obterPacientesComCache() {
  const agora = Date.now();
  if (_pacientesCacheData && (agora - _pacientesCacheTime) < 2000) return _pacientesCacheData;
  _pacientesCacheData = await ipcRenderer.invoke('listar-pacientes');
  _pacientesCacheTime = agora;
  return _pacientesCacheData;
}

async function carregarPacientes() {
  try {
    const pacientes = await obterPacientesComCache();
    const container = document.getElementById('pacientes-lista');
    if (pacientes.length === 0) {
      container.innerHTML = `<div class="empty-state"><span>📋</span><p>Nenhum paciente cadastrado ainda.</p><p>Clique em <strong>"Novo Paciente"</strong> para começar.</p></div>`;
      return;
    }
    container.innerHTML = `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px;">` +
      pacientes.map(p => `
        <div class="patient-card">
          <div class="patient-avatar">${p.nome_completo.split(' ').slice(0,2).map(w=>w[0]).join('').toUpperCase()}</div>
          <div class="patient-info">
            <div class="patient-name patient-name-clicavel" onclick="abrirPaciente('${p.id}')" title="Abrir prontuário">${p.nome_completo}</div>
            <div class="patient-meta">📞 ${p.telefone || '—'} ${p.idade ? '· ' + p.idade + ' anos' : ''}</div>
            <div class="patient-meta">🪪 ${formatarCPF(p.cpf)}</div>
            ${p.valor_sessao ? `<div class="patient-meta" style="color:var(--success);font-weight:600;">💰 R$ ${Number(p.valor_sessao).toFixed(2).replace('.',',')}</div>` : ''}
          </div>
          <div class="patient-actions">
            <button class="btn btn-primary btn-sm" onclick="abrirPaciente('${p.id}')">📂</button>
            <button class="btn btn-warn btn-sm" onclick="editarPaciente('${p.id}')">✏️</button>
            <button class="btn btn-danger btn-sm" onclick="deletarPaciente('${p.id}')">🗑️</button>
          </div>
        </div>`).join('') + '</div>';
  } catch (err) { console.error('Erro ao carregar pacientes:', err); }
}

function filtrarPacientes() {
  const busca = document.getElementById('search-paciente').value.toLowerCase();
  document.querySelectorAll('.patient-card').forEach(card => {
    card.style.display = card.textContent.toLowerCase().includes(busca) ? '' : 'none';
  });
}

function atualizarProfissionaisCadastroPaciente(selectedId = '') {
  const wrap = document.getElementById('paciente-profissional-wrap');
  const select = document.getElementById('paciente-profissional');
  if (!wrap || !select) return;
  if (!isReceptionUser()) {
    wrap.style.display = 'none';
    select.innerHTML = '<option value="">Selecione o profissional responsável</option>';
    select.value = '';
    return;
  }
  wrap.style.display = 'block';
  const professionals = (Array.isArray(agdProfessionals) ? agdProfessionals : []).filter(item => item.role !== 'recepcao');
  const desired = String(selectedId || select.value || '');
  select.innerHTML = '<option value="">Selecione o profissional responsável</option>' + professionals.map(item => `
    <option value="${item.id}">${esc(item.nome || item.usuario || `Profissional ${item.id}`)}</option>
  `).join('');
  select.value = professionals.some(item => String(item.id) === desired) ? desired : '';
}

async function iniciarAtendimento(patId, ev) {
  if (ev) ev.stopPropagation();
  if (isReceptionUser()) { agdToast('d', 'Acesso restrito', 'O perfil Recepção não pode abrir prontuários.'); return; }
  if (!patId) { agdToast('d', 'Paciente não identificado', 'Não foi possível localizar o paciente deste agendamento.'); return; }
  const paciente = await ipcRenderer.invoke('buscar-paciente', patId);
  if (!paciente) {
    agdToast('d', 'Prontuário não encontrado', 'Este contato da agenda ainda não está vinculado a um paciente completo. Edite-o no cadastro para criar o prontuário.');
    return;
  }
  await abrirPaciente(patId);
}

async function abrirPaciente(id) {
  try {
    const paciente = await ipcRenderer.invoke('buscar-paciente', id);
    pacienteAtual = paciente;
    document.getElementById('anamnese-nome-paciente').textContent = paciente.nome_completo;
    document.getElementById('anamnese-paciente-id').value = paciente.id;
    document.getElementById('evolucao-paciente-id').value = paciente.id;
    // Evita que uma edição de evolução deixada aberta de outro paciente sobrescreva dados ao salvar.
    limparFormEvolucao();
    restaurarRascunhoEvolucao();
    atualizarBarraMeet();
    await carregarAnamnese(paciente.id);
    showSection('anamnese-paciente', null);
    showTab('tab-anamnese', document.getElementById('tab-btn-anamnese'));
  } catch (err) { console.error('Erro ao abrir paciente:', err); alert('Erro ao abrir prontuário.'); }
}

async function editarPaciente(id) {
  try {
    const p = await ipcRenderer.invoke('buscar-paciente', id);
    document.getElementById('paciente-id').value         = p.id;
    document.getElementById('nome_completo').value       = p.nome_completo || '';
    document.getElementById('cpf').value                 = formatarCPF(p.cpf) || '';
    document.getElementById('sexo').value                = p.sexo || '';
    document.getElementById('data_nascimento').value     = p.data_nascimento || '';
    document.getElementById('idade').value               = p.idade || '';
    document.getElementById('apelido').value             = p.apelido || '';
    document.getElementById('filhos').value              = p.filhos || '';
    document.getElementById('quantidade_filhos').value   = p.quantidade_filhos || '';
    document.getElementById('estado_civil').value        = p.estado_civil || '';
    document.getElementById('naturalidade').value        = p.naturalidade || '';
    document.getElementById('nacionalidade').value       = p.nacionalidade || '';
    document.getElementById('escolaridade').value        = p.escolaridade || '';
    document.getElementById('profissao_atual').value     = p.profissao_atual || '';
    document.getElementById('telefone').value            = p.telefone || '';
   document.getElementById('contato_emergencia').value  = p.contato_emergencia || '';
document.getElementById('Nome_do_Contato_de_Emergencia').value  = p.nome_contato_emergencia || '';
document.getElementById('valor_sessao').value        = p.valor_sessao != null ? p.valor_sessao : '';
    const campoMeet = document.getElementById('link_meet_paciente'); if (campoMeet) campoMeet.value = p.link_meet || '';
    document.getElementById('titulo-form-paciente').textContent = 'Editar Paciente';
    document.getElementById('paciente-owner-user-id').value = p.usuario_id ? String(p.usuario_id) : '';
    if (p.filhos === 'Sim') document.getElementById('div-quantidade-filhos').style.display = 'block';
    await carregarPerguntasDinamicasPaciente(p.usuario_id, dynamicParseJson(p.dynamic_answers_json, {}));
    showSection('novo-paciente', document.getElementById('menu-novo'));
  } catch (err) { console.error('Erro ao editar paciente:', err); }
}

async function deletarPaciente(id, nome = '') {
  if (!nome) {
    try {
      const p = await ipcRenderer.invoke('buscar-paciente', id);
      nome = p?.nome_completo || '';
    } catch (_) {}
  }
  const msg = nome
    ? `Excluir o paciente "${nome}"?\n\nTodos os dados serão apagados permanentemente!`
    : 'Excluir este paciente?\n\nTodos os dados serão apagados permanentemente!';
  if (!confirm(msg)) return;
  await ipcRenderer.invoke('deletar-paciente', id);
  invalidarCachePacientes();
  if (pacienteAtual && String(pacienteAtual.id) === String(id)) {
    pacienteAtual = null;
    anamneseAtual = null;
    showSection('lista-pacientes', document.getElementById('menu-lista'));
  }
  await carregarPacientes();
  await carregarPacientesFinanceiro();
  agdToast('s', '✅ Paciente excluído', nome || 'Registro removido com sucesso.');
}

async function salvarPaciente(e) {
  e.preventDefault();
  const id  = document.getElementById('paciente-id').value;
  const cpf = document.getElementById('cpf').value.replace(/\D/g, '');
  if (!validarCPF(cpf)) { alert('CPF inválido. Confira os números digitados.'); return; }
  const valorSessaoRaw = document.getElementById('valor_sessao').value;
  const linkMeetRaw = (document.getElementById('link_meet_paciente')?.value || '').trim();
  const linkMeet = normalizarLinkMeet(linkMeetRaw);
  if (linkMeet === null) { alert('O link da videochamada é inválido. Cole o endereço completo da sala, por exemplo: https://meet.google.com/abc-defg-hij'); return; }
  const profissionalResponsavelId = document.getElementById('paciente-profissional')?.value || '';
  const dynamicAnswers = coletarRespostasDinamicas('paciente');
  const p = {
    nome_completo:      document.getElementById('nome_completo').value,
    cpf,
    sexo:               document.getElementById('sexo').value,
    data_nascimento:    document.getElementById('data_nascimento').value,
    idade:              parseInt(document.getElementById('idade').value) || null,
    apelido:            document.getElementById('apelido').value,
    filhos:             document.getElementById('filhos').value,
    quantidade_filhos:  parseInt(document.getElementById('quantidade_filhos').value) || null,
    estado_civil:       document.getElementById('estado_civil').value,
    naturalidade:       document.getElementById('naturalidade').value,
    nacionalidade:      document.getElementById('nacionalidade').value,
    escolaridade:       document.getElementById('escolaridade').value,
    profissao_atual:    document.getElementById('profissao_atual').value,
    telefone:           document.getElementById('telefone').value,
    contato_emergencia: document.getElementById('contato_emergencia').value,
nome_contato_emergencia: document.getElementById('Nome_do_Contato_de_Emergencia').value,
valor_sessao: valorSessaoRaw !== '' ? parseFloat(valorSessaoRaw) : null,
link_meet: linkMeet || null,
dynamic_answers_json: JSON.stringify(dynamicAnswers)
  };
  if (!id && isReceptionUser()) {
    if (!profissionalResponsavelId) {
      alert('Selecione o profissional responsável pelo novo paciente.');
      return;
    }
    p.usuario_id = profissionalResponsavelId;
  }
  try {
    const btn = e.submitter || document.querySelector('#form-paciente button[type="submit"]');
    if (btn) btn.dataset.textoCarregando = 'Salvando...';
    await comBotaoCarregando(btn, async () => {
      let novoPacienteId = null;
      if (id) {
        await ipcRenderer.invoke('atualizar-paciente', id, p);
        agdToast('s','✅ Paciente atualizado!','');
      } else {
        const criado = await ipcRenderer.invoke('criar-paciente', p);
        novoPacienteId = criado.id;
        agdToast('s','✅ Paciente cadastrado!','');
      }
      limparFormPaciente();
      invalidarCachePacientes();

      if (novoPacienteId && agdRetomarAgendamentoContexto) {
        const contexto = agdRetomarAgendamentoContexto;
        agdRetomarAgendamentoContexto = null;
        await agdRetomarAgendamentoComNovoPaciente({ id: novoPacienteId, name: p.nome_completo, wa: p.telefone, birth: p.data_nascimento, cpf: p.cpf }, contexto);
        return;
      }
      if (!isReceptionUser()) {
        carregarPacientes();
        await carregarPacientesFinanceiro();
        showSection('lista-pacientes', document.getElementById('menu-lista'));
      }
    });
  } catch (err) {
    if (err.message && err.message.includes('UNIQUE')) alert('Este CPF já está cadastrado.');
    else alert(err.message || 'Erro ao salvar paciente.');
  }
}

async function agdRetomarAgendamentoComNovoPaciente(pacienteNovo, contexto) {
  await agdLoadForLoggedUser();
  agdOpenAptModal();
  agdSelPatient(pacienteNovo);
  if (contexto.date) document.getElementById('aptDate').value = contexto.date;
  if (contexto.time) document.getElementById('aptTime').value = contexto.time;
  if (contexto.obs) document.getElementById('aptObs').value = contexto.obs;
  if (contexto.professionalId) {
    const profField = document.getElementById('aptProfessional');
    if (profField) profField.value = contexto.professionalId;
  }
  agdToast('s', '📅 Continue o agendamento', 'Paciente selecionado — confirme data e horário.');
}

function limparFormPaciente() {
  document.getElementById('form-paciente').reset();
  document.getElementById('paciente-id').value = '';
  document.getElementById('titulo-form-paciente').textContent = 'Cadastro de Novo Paciente';
  document.getElementById('div-quantidade-filhos').style.display = 'none';
  const cpfAviso = document.getElementById('cpf-aviso');
  if (cpfAviso) { cpfAviso.textContent = ''; cpfAviso.className = 'cpf-aviso'; }
  const ownerInput = document.getElementById('paciente-owner-user-id');
  if (ownerInput) ownerInput.value = !isReceptionUser() && usuarioLogado?.id ? String(usuarioLogado.id) : '';
  dynamicAnswerStore.paciente = {};
  atualizarProfissionaisCadastroPaciente();
  carregarPerguntasDinamicasPaciente(dynamicGetOwnerUserIdForPatientForm(), {});
}

// ══ ANAMNESE ═══════════════════════════════════════════════
async function carregarAnamnese(pacienteId) {
  try {
    const anamnese = await ipcRenderer.invoke('buscar-anamnese', pacienteId);
    anamneseAtual = anamnese;
    if (!anamnese) {
      limparFormAnamnese();
      await carregarDadosProfissionalSalvos();
      await carregarPerguntasDinamicasAnamnese(pacienteAtual?.usuario_id, {});
      return;
    }
    document.getElementById('anamnese-id').value = anamnese.id || '';
    const campos = [
      'queixa_principal','inicio_queixa','como_comecou','mudancas_observadas','principais_sintomas',
      'detalhes_cognitivas','detalhes_afetivo_emocionais','psicomotricidade','habitos_rotina',
      'estado_saude_fisica','historico_escolar_profissional','historico_familiar',
      'alguem_doente_familia','qual_doenca_familia','alguem_internado_familia','especificar_internacao',
      'doenca_hereditaria','qual_doenca_hereditaria','historico_transtorno_mental_familia',
      'qual_transtorno_familia','quem_transtorno_familia','automutilacao','motivo_automutilacao',
      'pensamento_suicida','motivo_pensamento_suicida','detalhes_tentativa_suicidio','vicios_familia',
      'possui_doenca','qual_doenca','cirurgia','especificar_cirurgia','hospitalizado',
      'quando_hospitalizado','motivo_hospitalizacao','tontura_convulsao','motivo_tontura','deficiencia',
      'qual_deficiencia','dores_cabeca','motivo_dores_cabeca','ouve_vozes','experiencia_vozes',
      'dorme_bem','dificuldade_sono','sono_qualidade','motivo_sono_ruim','usa_medicamento',
      'quais_medicamentos','fuma','detalhes_fumo','bebe_alcool','qual_bebida','detalhes_alcool',
      'situacoes_bebe','alteracoes_comportamento_alcool','outras_drogas','quais_drogas','detalhes_drogas',
      'bebe_cafe','detalhes_cafe','tratamento_anterior','detalhes_tratamento','violencia_fisica',
      'detalhes_violencia','abuso_sexual','detalhes_abuso','ultima_consulta_medica','desmaio',
      'motivo_desmaio','como_se_ve','relacionamento_social','como_e_visto','perdeu_controle',
      'situacao_perdeu_controle','situacoes_irritacao','atividades_lazer','religiao',
      'hipotese_diagnostica','resumo_sessao','data_sessao','objetivo_sessao','resultados_obtidos',
      'informacoes_complementares','local_assinatura','data_assinatura','nome_psicologo','crp'
    ];
    campos.forEach(campo => {
      const el = document.getElementById(campo);
      if (el && anamnese[campo] != null) el.value = anamnese[campo];
    });
    preencherCheckboxes('cog-group',  anamnese.queixas_cognitivas,        'queixas_cognitivas');
    preencherCheckboxes('afet-group', anamnese.queixas_afetivo_emocionais, 'queixas_afetivo_emocionais');
    await carregarPerguntasDinamicasAnamnese(pacienteAtual?.usuario_id, dynamicParseJson(anamnese.dynamic_answers_json, {}));
    atualizarCamposCondicionais();
  } catch (err) { console.error('Erro ao carregar anamnese:', err); }
}

function preencherCheckboxes(groupId, valorStr, hiddenId) {
  if (!valorStr) return;
  const valores = valorStr.split(',').map(v => v.trim());
  document.getElementById(groupId).querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.checked = valores.includes(cb.value);
  });
  document.getElementById(hiddenId).value = valorStr;
}

function coletarDadosAnamnese(pacienteId, cognitivas, afetivos) {
  const v = id => { const el = document.getElementById(id); return el ? el.value : ''; };
  const dynamicAnswers = coletarRespostasDinamicas('anamnese');
  return {
    paciente_id: pacienteId,
    queixa_principal: v('queixa_principal'), inicio_queixa: v('inicio_queixa'),
    como_comecou: v('como_comecou'), mudancas_observadas: v('mudancas_observadas'),
    principais_sintomas: v('principais_sintomas'), queixas_cognitivas: cognitivas,
    detalhes_cognitivas: v('detalhes_cognitivas'), queixas_afetivo_emocionais: afetivos,
    detalhes_afetivo_emocionais: v('detalhes_afetivo_emocionais'), psicomotricidade: v('psicomotricidade'),
    habitos_rotina: v('habitos_rotina'), estado_saude_fisica: v('estado_saude_fisica'),
    historico_escolar_profissional: v('historico_escolar_profissional'), historico_familiar: v('historico_familiar'),
    alguem_doente_familia: v('alguem_doente_familia'), qual_doenca_familia: v('qual_doenca_familia'),
    alguem_internado_familia: v('alguem_internado_familia'), especificar_internacao: v('especificar_internacao'),
    doenca_hereditaria: v('doenca_hereditaria'), qual_doenca_hereditaria: v('qual_doenca_hereditaria'),
    historico_transtorno_mental_familia: v('historico_transtorno_mental_familia'),
    qual_transtorno_familia: v('qual_transtorno_familia'), quem_transtorno_familia: v('quem_transtorno_familia'),
    automutilacao: v('automutilacao'), motivo_automutilacao: v('motivo_automutilacao'),
    pensamento_suicida: v('pensamento_suicida'), motivo_pensamento_suicida: v('motivo_pensamento_suicida'),
    detalhes_tentativa_suicidio: v('detalhes_tentativa_suicidio'), vicios_familia: v('vicios_familia'),
    possui_doenca: v('possui_doenca'), qual_doenca: v('qual_doenca'), cirurgia: v('cirurgia'),
    especificar_cirurgia: v('especificar_cirurgia'), hospitalizado: v('hospitalizado'),
    quando_hospitalizado: v('quando_hospitalizado'), motivo_hospitalizacao: v('motivo_hospitalizacao'),
    tontura_convulsao: v('tontura_convulsao'), motivo_tontura: v('motivo_tontura'),
    deficiencia: v('deficiencia'), qual_deficiencia: v('qual_deficiencia'),
    dores_cabeca: v('dores_cabeca'), motivo_dores_cabeca: v('motivo_dores_cabeca'),
    ouve_vozes: v('ouve_vozes'), experiencia_vozes: v('experiencia_vozes'),
    dorme_bem: v('dorme_bem'), dificuldade_sono: v('dificuldade_sono'),
    sono_qualidade: v('sono_qualidade'), motivo_sono_ruim: v('motivo_sono_ruim'),
    usa_medicamento: v('usa_medicamento'), quais_medicamentos: v('quais_medicamentos'),
    fuma: v('fuma'), detalhes_fumo: v('detalhes_fumo'), bebe_alcool: v('bebe_alcool'),
    qual_bebida: v('qual_bebida'), detalhes_alcool: v('detalhes_alcool'),
    situacoes_bebe: v('situacoes_bebe'), alteracoes_comportamento_alcool: v('alteracoes_comportamento_alcool'),
    outras_drogas: v('outras_drogas'), quais_drogas: v('quais_drogas'), detalhes_drogas: v('detalhes_drogas'),
    bebe_cafe: v('bebe_cafe'), detalhes_cafe: v('detalhes_cafe'),
    tratamento_anterior: v('tratamento_anterior'), detalhes_tratamento: v('detalhes_tratamento'),
    violencia_fisica: v('violencia_fisica'), detalhes_violencia: v('detalhes_violencia'),
    abuso_sexual: v('abuso_sexual'), detalhes_abuso: v('detalhes_abuso'),
    ultima_consulta_medica: v('ultima_consulta_medica'), desmaio: v('desmaio'), motivo_desmaio: v('motivo_desmaio'),
    como_se_ve: v('como_se_ve'), relacionamento_social: v('relacionamento_social'),
    como_e_visto: v('como_e_visto'), perdeu_controle: v('perdeu_controle'),
    situacao_perdeu_controle: v('situacao_perdeu_controle'), situacoes_irritacao: v('situacoes_irritacao'),
    atividades_lazer: v('atividades_lazer'), religiao: v('religiao'),
    hipotese_diagnostica: v('hipotese_diagnostica'), resumo_sessao: v('resumo_sessao'),
    data_sessao: v('data_sessao'), objetivo_sessao: v('objetivo_sessao'),
    resultados_obtidos: v('resultados_obtidos'), informacoes_complementares: v('informacoes_complementares'),
    local_assinatura: v('local_assinatura'), data_assinatura: v('data_assinatura'),
    nome_psicologo: v('nome_psicologo'), crp: v('crp'),
    dynamic_answers_json: JSON.stringify(dynamicAnswers)
  };
}

async function salvarAnamnese(e) {
  e.preventDefault();
  const pacienteId = document.getElementById('anamnese-paciente-id').value;
  const anamneseId = document.getElementById('anamnese-id').value;
  if (!pacienteId) { alert('Nenhum paciente selecionado.'); return; }
  const cognitivas = Array.from(document.getElementById('cog-group').querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value).join(', ');
  const afetivos   = Array.from(document.getElementById('afet-group').querySelectorAll('input[type="checkbox"]:checked')).map(cb => cb.value).join(', ');
  const anamnese = coletarDadosAnamnese(pacienteId, cognitivas, afetivos);
  const btn = e.submitter || document.querySelector('#form-anamnese button[type="submit"]');
  if (btn) btn.dataset.textoCarregando = 'Salvando...';
  await comBotaoCarregando(btn, async () => {
    try {
      if (anamneseId) {
        await ipcRenderer.invoke('atualizar-anamnese', anamneseId, anamnese);
      } else {
        const result = await ipcRenderer.invoke('salvar-anamnese', anamnese);
        document.getElementById('anamnese-id').value = result.id;
      }
      agdToast('s', '✅ Anamnese salva com sucesso!', '');
    } catch (err) { console.error('Erro ao salvar anamnese:', err); alert('Erro ao salvar anamnese.'); }
  });
}

function limparFormAnamnese() {
  document.getElementById('form-anamnese').reset();
  document.getElementById('anamnese-id').value = '';
  document.getElementById('cog-group').querySelectorAll('input[type="checkbox"]').forEach(cb => cb.checked = false);
  document.getElementById('afet-group').querySelectorAll('input[type="checkbox"]').forEach(cb => cb.checked = false);
  dynamicAnswerStore.anamnese = {};
  renderizarPerguntasDinamicas('anamnese', dynamicQuestionsCache.anamnese || [], {});
}

async function carregarDadosProfissionalSalvos() {
  try {
    const configs = await ipcRenderer.invoke('obter-todas-configs');
    if (configs.prof_nome) { const el = document.getElementById('nome_psicologo'); if (el) el.value = configs.prof_nome; }
    if (configs.prof_crp)  { const el = document.getElementById('crp'); if (el) el.value = configs.prof_crp; }
    if (configs.prof_local){ const el = document.getElementById('local_assinatura'); if (el) el.value = configs.prof_local; }
    const hoje = new Date().toISOString().slice(0,10);
    const elData = document.getElementById('data_assinatura'); if (elData && !elData.value) elData.value = hoje;
  } catch(e) {}
}

async function salvarDadosProfissional() {
  const nome  = document.getElementById('nome_psicologo').value;
  const crp   = document.getElementById('crp').value;
  const local = document.getElementById('local_assinatura').value;
  await ipcRenderer.invoke('salvar-config', { chave: 'prof_nome',  valor: nome  });
  await ipcRenderer.invoke('salvar-config', { chave: 'prof_crp',   valor: crp   });
  await ipcRenderer.invoke('salvar-config', { chave: 'prof_local', valor: local });
  agdToast('s', '✅ Dados do profissional salvos', '');
}

// ══ EVOLUÇÃO ═══════════════════════════════════════════════
function formatarTamanhoArquivo(bytes) {
  const size = Number(bytes || 0);
  if (!size) return '0 KB';
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(2).replace('.', ',')} MB`;
  return `${Math.max(size / 1024, 0.1).toFixed(1).replace('.', ',')} KB`;
}

function iconeDocumentoEvolucao(doc = {}) {
  const mime = String(doc.mime_type || '').toLowerCase();
  if (mime.includes('pdf')) return '📄';
  if (mime.includes('image')) return '🖼️';
  return '📎';
}

function renderizarDocumentosEvolucao(documentos = []) {
  if (!Array.isArray(documentos) || documentos.length === 0) {
    return '<div class="evolution-documents-empty">Nenhum documento anexado nesta evolução.</div>';
  }
  return `<div class="evolution-documents-list">${documentos.map(doc => `
    <div class="evolution-document-item">
      <div class="evolution-document-main">
        <div class="evolution-document-icon">${iconeDocumentoEvolucao(doc)}</div>
        <div>
          <div class="evolution-document-name">${esc(doc.nome_original || 'Documento')}</div>
          <div class="evolution-document-meta">${formatarTamanhoArquivo(doc.tamanho)} · ${formatarData((doc.created_at || '').slice(0,10)) || 'Sem data'}</div>
        </div>
      </div>
      <div class="evolution-document-actions">
        <button class="btn btn-outline btn-sm" type="button" onclick="visualizarDocumentoEvolucao('${doc.id}')">👁️ Visualizar</button>
        <button class="btn btn-primary btn-sm" type="button" onclick="baixarDocumentoEvolucao('${doc.id}')">⬇️ Baixar</button>
        <button class="btn btn-danger btn-sm" type="button" onclick="excluirDocumentoEvolucao('${doc.id}')">🗑️ Excluir</button>
      </div>
    </div>
    <div class="evolution-document-preview hidden" id="doc-preview-${doc.id}"></div>
  `).join('')}</div>`;
}

async function carregarEvolucoes(pacienteId) {
  try {
    const evolucoes = await ipcRenderer.invoke('listar-evolucoes', pacienteId);
    evolucoesCache = Array.isArray(evolucoes) ? evolucoes : [];
    atualizarBarraMeet();
    const container = document.getElementById('lista-evolucoes');
    if (!evolucoes || evolucoes.length === 0) {
      container.innerHTML = `<div class="empty-state"><span>📝</span><p>Nenhum atendimento registrado.</p></div>`;
      return;
    }
    container.innerHTML = evolucoes.map((e, index) => {
      const conteudoCompleto = `
        ${e.objetivo_consulta ? `<div class="evolution-objective"><span>🎯 Objetivo da consulta:</span> ${esc(e.objetivo_consulta)}</div>` : ''}
        <div class="evolution-text">${esc(e.relato)}</div>
        ${e.intervencoes_realizadas ? `<div class="evolution-objective"><span>🛠️ Intervenções realizadas:</span> ${esc(e.intervencoes_realizadas)}</div>` : ''}
        ${e.tarefas_casa ? `<div class="evolution-objective"><span>🏠 Tarefas de casa:</span> ${esc(e.tarefas_casa)}</div>` : ''}
        ${e.objetivos_proxima_sessao ? `<div class="evolution-objective"><span>🎯 Objetivos para próxima sessão:</span> ${esc(e.objetivos_proxima_sessao)}</div>` : ''}
        ${e.encaminhamentos ? `<div class="evolution-objective"><span>➡️ Encaminhamentos:</span> ${esc(e.encaminhamentos)}</div>` : ''}
        <div class="evolution-documents">
          <div class="evolution-documents-header">
            <span>📎 Documentos anexados</span>
            <button class="btn btn-outline btn-sm" type="button" onclick="anexarDocumentoEvolucao('${e.id}', '${e.paciente_id}')">Anexar documento</button>
          </div>
          ${renderizarDocumentosEvolucao(e.documentos || [])}
        </div>
        <div class="evolution-actions">
          <button class="btn btn-warn btn-sm" onclick="editarEvolucaoPorIndice(${index})">✏️</button>
          <button class="btn btn-danger btn-sm" onclick="deletarEvolucao('${e.id}')">🗑️</button>
        </div>`;

      const ehMaisRecente = index === 0;
      return `
      <div class="evolution-item">
        <div class="evolution-date-row${ehMaisRecente ? '' : ' evolution-date-row-clicavel'}" ${ehMaisRecente ? '' : `onclick="agdAlternarEvolucao(${index})"`}>
          <div>
            <div class="evolution-date">📅 ${formatarData(e.data_atendimento)}${ehMaisRecente ? ' <span class="evolution-badge-recente">Mais recente</span>' : ''}</div>
            ${e.updated_at ? `<div class="evolution-updated-at">🕒 Atualizado em: ${formatarDataHora(e.updated_at)}</div>` : ''}
          </div>
          ${ehMaisRecente ? '' : `<span class="evolution-seta" id="evolution-seta-${index}">▼</span>`}
        </div>
        <div class="evolution-conteudo${ehMaisRecente ? '' : ' hidden'}" id="evolution-conteudo-${index}">${conteudoCompleto}</div>
      </div>`;
    }).join('');
  } catch (err) { console.error('Erro ao carregar evoluções:', err); }
}

function agdAlternarEvolucao(index) {
  const conteudo = document.getElementById(`evolution-conteudo-${index}`);
  const seta = document.getElementById(`evolution-seta-${index}`);
  if (!conteudo) return;
  const abrindo = conteudo.classList.contains('hidden');
  conteudo.classList.toggle('hidden');
  if (seta) seta.textContent = abrindo ? '▲' : '▼';
}

// ══ ATENDIMENTO POR VÍDEO (Google Meet) ════════════════════
let modoAtendimentoAtivo = false;
let resumoUltimaAberto = true;
const CAMPOS_RASCUNHO_EVOLUCAO = ['data_atendimento', 'objetivo_consulta_evolucao', 'relato_evolucao', 'intervencoes_realizadas', 'tarefas_casa', 'objetivos_proxima_sessao', 'encaminhamentos_evolucao'];

// Retorna '' (vazio), o link normalizado (https://...) ou null (inválido).
function normalizarLinkMeet(valor) {
  const v = String(valor || '').trim();
  if (!v) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(v) ? v : 'https://' + v);
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.toString() : null;
  } catch { return null; }
}

function abrirNovoMeet() { ipcRenderer.invoke('abrir-link-externo', 'https://meet.new').catch(() => {}); }

function ehAppDesktop() { return typeof require !== 'undefined'; }

// Abre a videochamada do paciente. No navegador, em modo atendimento, abre numa janela na metade esquerda da tela.
function abrirMeet() {
  const link = pacienteAtual?.link_meet;
  if (!link) { agdToast('d', 'Sem link da videochamada', 'Cole o link da videochamada deste paciente na barra acima.'); return; }
  if (ehAppDesktop() || !modoAtendimentoAtivo) {
    ipcRenderer.invoke('abrir-link-externo', link).catch(() => {});
    return;
  }
  const larg = Math.floor(screen.availWidth / 2);
  const esq = (screen.availLeft || 0);
  const janela = window.open(link, '_blank', `popup=yes,noopener,noreferrer,width=${larg},height=${screen.availHeight},left=${esq},top=${screen.availTop || 0}`);
  if (!janela) agdToast('d', 'Janela bloqueada', 'O navegador bloqueou a janela da videochamada. Permita pop-ups para este site e tente de novo.');
}

function ajustarLarguraAtendimento() {
  // Se a janela do sistema está larga (tela cheia), usa só a metade direita para a videochamada caber ao lado.
  const larga = window.innerWidth > (screen.availWidth || window.innerWidth) * 0.75;
  document.body.classList.toggle('atend-meia', modoAtendimentoAtivo && larga && !ehAppDesktop());
}
window.addEventListener('resize', () => { if (modoAtendimentoAtivo) ajustarLarguraAtendimento(); });

async function entrarModoAtendimento() {
  if (!pacienteAtual?.link_meet) { agdToast('d', 'Sem link da videochamada', 'Cole o link da videochamada deste paciente na barra acima.'); return; }
  modoAtendimentoAtivo = true;
  document.body.classList.add('modo-atendimento');
  abrirMeet(); // primeiro, enquanto o clique ainda vale para abrir a janela
  showTab('tab-evolucao', document.getElementById('tab-btn-evolucao'));
  restaurarRascunhoEvolucao();
  if (ehAppDesktop()) { try { await ipcRenderer.invoke('janela-modo-atendimento', true); } catch {} }
  ajustarLarguraAtendimento();
  atualizarBarraMeet();
}

function sairModoAtendimento() {
  const estava = modoAtendimentoAtivo;
  modoAtendimentoAtivo = false;
  document.body.classList.remove('modo-atendimento', 'atend-meia');
  if (estava && ehAppDesktop()) { ipcRenderer.invoke('janela-modo-atendimento', false).catch(() => {}); }
  atualizarBarraMeet();
}

async function salvarLinkMeetPaciente() {
  if (!pacienteAtual) return;
  const campo = document.getElementById('meet-link-input');
  const link = normalizarLinkMeet(campo ? campo.value : '');
  if (link === null || link === '') { agdToast('d', 'Link inválido', 'Cole o endereço completo da sala de videochamada.'); return; }
  const res = await ipcRenderer.invoke('atualizar-link-meet', pacienteAtual.id, link);
  if (res && res.success === false) { agdToast('d', 'Não foi possível salvar', res.message || 'Tente novamente.'); return; }
  pacienteAtual.link_meet = link;
  agdToast('s', '✅ Link salvo', '');
  atualizarBarraMeet();
}

function trocarLinkMeetPaciente() {
  if (!pacienteAtual) return;
  pacienteAtual.link_meet = null; // só na tela: reabre o campo; o link antigo continua salvo até você salvar outro
  atualizarBarraMeet(true);
}

function atualizarBarraMeet(editando = false) {
  const acoes = document.getElementById('meet-bar-acoes');
  const status = document.getElementById('meet-bar-status');
  const ultima = document.getElementById('meet-ultima');
  if (!acoes) return;
  if (!pacienteAtual) { acoes.innerHTML = ''; return; }
  const link = pacienteAtual.link_meet;
  if (!link) {
    status.textContent = 'Informe o link da videochamada deste paciente';
    acoes.innerHTML = `<input type="text" id="meet-link-input" placeholder="Cole aqui o link da sala (Meet, Zoom, Teams…)">
      <button class="btn btn-primary btn-sm" type="button" onclick="salvarLinkMeetPaciente()">💾 Salvar link</button>
      <button class="btn btn-outline btn-sm" type="button" onclick="abrirNovoMeet()">Criar sala no Google Meet</button>`;
  } else if (modoAtendimentoAtivo) {
    status.textContent = 'Modo atendimento ativo';
    acoes.innerHTML = `<button class="btn btn-outline btn-sm" type="button" onclick="abrirMeet()">📹 Reabrir videochamada</button>
      <button class="btn btn-warn btn-sm" type="button" onclick="sairModoAtendimento()">↩ Sair do modo atendimento</button>`;
  } else {
    status.textContent = 'Link salvo';
    acoes.innerHTML = `<button class="btn btn-primary btn-sm" type="button" onclick="entrarModoAtendimento()">🩺 Iniciar atendimento com videochamada</button>
      <button class="btn btn-outline btn-sm" type="button" onclick="abrirMeet()">Só abrir a videochamada</button>
      <button class="btn btn-outline btn-sm" type="button" onclick="trocarLinkMeetPaciente()">✏️ Trocar link</button>`;
  }
  // Resumo da última sessão, visível no modo atendimento
  if (ultima) {
    const ult = Array.isArray(evolucoesCache) ? evolucoesCache[0] : null;
    if (modoAtendimentoAtivo && ult && String(ult.paciente_id) === String(pacienteAtual.id)) {
      const trecho = t => String(t || '').trim().slice(0, 350);
      const linhas = [];
      if (ult.objetivos_proxima_sessao) linhas.push('🎯 Objetivos combinados para esta sessão: ' + trecho(ult.objetivos_proxima_sessao));
      if (ult.tarefas_casa) linhas.push('🏠 Tarefas de casa: ' + trecho(ult.tarefas_casa));
      linhas.push('📝 ' + trecho(ult.relato) + (String(ult.relato || '').length > 350 ? '…' : ''));
      ultima.innerHTML = `<details ${resumoUltimaAberto ? 'open' : ''} ontoggle="resumoUltimaAberto = this.open"><summary>Última sessão (${esc(formatarData(ult.data_atendimento))})</summary><div class="meet-ultima-corpo">${esc(linhas.join('\n'))}</div></details>`;
      ultima.style.display = '';
    } else { ultima.style.display = 'none'; ultima.textContent = ''; }
  }
}

// ── Rascunho da evolução (guardado só nesta sessão do navegador/aplicativo) ──
function chaveRascunhoEvolucao() {
  return pacienteAtual ? `rascunho_evolucao_${usuarioLogado?.cloudId || usuarioLogado?.id || 'u'}_${pacienteAtual.id}` : null;
}
function salvarRascunhoEvolucao() {
  const k = chaveRascunhoEvolucao(); if (!k) return;
  if (document.getElementById('evolucao-id')?.value) return; // editando uma evolução existente: sem rascunho
  const d = {}; let temTexto = false;
  CAMPOS_RASCUNHO_EVOLUCAO.forEach(id => {
    const v = document.getElementById(id)?.value || '';
    d[id] = v; if (v && id !== 'data_atendimento') temTexto = true;
  });
  try { if (temTexto) sessionStorage.setItem(k, JSON.stringify(d)); else sessionStorage.removeItem(k); } catch {}
}
function restaurarRascunhoEvolucao() {
  const k = chaveRascunhoEvolucao(); if (!k) return;
  if (document.getElementById('evolucao-id')?.value) return;
  if (CAMPOS_RASCUNHO_EVOLUCAO.some(id => id !== 'data_atendimento' && document.getElementById(id)?.value)) return;
  try {
    const raw = sessionStorage.getItem(k); if (!raw) return;
    const d = JSON.parse(raw);
    CAMPOS_RASCUNHO_EVOLUCAO.forEach(id => { const el = document.getElementById(id); if (el && d[id] != null) el.value = d[id]; });
    agdToast('s', 'Rascunho restaurado', 'Recuperamos o que você havia digitado nesta evolução.');
  } catch {}
}
function apagarRascunhoEvolucao() {
  const k = chaveRascunhoEvolucao(); if (!k) return;
  try { sessionStorage.removeItem(k); } catch {}
}
document.addEventListener('input', e => { if (e.target && e.target.closest && e.target.closest('#form-evolucao')) salvarRascunhoEvolucao(); });

async function salvarEvolucao(e) {
  e.preventDefault();
  const pacienteId = document.getElementById('evolucao-paciente-id').value;
  let evolucaoId = document.getElementById('evolucao-id').value;
  // Proteção: só trata como edição se a evolução pertence ao paciente aberto; senão cria uma nova.
  if (evolucaoId && !(evolucoesCache || []).some(ev => String(ev.id) === String(evolucaoId) && String(ev.paciente_id) === String(pacienteId))) evolucaoId = '';
  const data = document.getElementById('data_atendimento').value;
  const objetivoConsulta = document.getElementById('objetivo_consulta_evolucao').value.trim();
  const relato = document.getElementById('relato_evolucao').value;
  const intervencoesRealizadas = document.getElementById('intervencoes_realizadas').value.trim();
  const tarefasCasa = document.getElementById('tarefas_casa').value.trim();
  const objetivosProximaSessao = document.getElementById('objetivos_proxima_sessao').value.trim();
  const encaminhamentos = document.getElementById('encaminhamentos_evolucao').value.trim();
  if (!data || !relato) { alert('Preencha todos os campos obrigatórios.'); return; }
  const evolucao = {
    paciente_id: pacienteId, data_atendimento: data, objetivo_consulta: objetivoConsulta, relato,
    intervencoes_realizadas: intervencoesRealizadas, tarefas_casa: tarefasCasa,
    objetivos_proxima_sessao: objetivosProximaSessao, encaminhamentos
  };
  try {
    const btn = e.submitter || document.querySelector('#form-evolucao button[type="submit"]');
    if (btn) btn.dataset.textoCarregando = 'Salvando...';
    await comBotaoCarregando(btn, async () => {
      if (evolucaoId) await ipcRenderer.invoke('atualizar-evolucao', evolucaoId, evolucao);
      else await ipcRenderer.invoke('adicionar-evolucao', evolucao);
      if (!evolucaoId) apagarRascunhoEvolucao();
      limparFormEvolucao();
      carregarEvolucoes(pacienteId);
      agdToast('s', '✅ Evolução salva!', '');
    });
  } catch { alert('Erro ao salvar evolução.'); }
}

function editarEvolucaoPorIndice(index) {
  const item = evolucoesCache[index];
  if (!item) return;
  editarEvolucao(item.id, item.data_atendimento || '', item.relato || '', item.objetivo_consulta || '', item);
}

function editarEvolucao(id, data, relato, objetivoConsulta = '', item = {}) {
  document.getElementById('evolucao-id').value = id;
  document.getElementById('data_atendimento').value = data;
  document.getElementById('objetivo_consulta_evolucao').value = objetivoConsulta || '';
  document.getElementById('relato_evolucao').value = relato;
  document.getElementById('intervencoes_realizadas').value = item.intervencoes_realizadas || '';
  document.getElementById('tarefas_casa').value = item.tarefas_casa || '';
  document.getElementById('objetivos_proxima_sessao').value = item.objetivos_proxima_sessao || '';
  document.getElementById('encaminhamentos_evolucao').value = item.encaminhamentos || '';
}

async function anexarDocumentoEvolucao(evolucaoId, pacienteId) {
  try {
    const selected = await ipcRenderer.invoke('selecionar-documentos-evolucao', { evolucaoId, pacienteId });
    if (!Array.isArray(selected) || !selected.length) return;
    const res = await ipcRenderer.invoke('anexar-documentos-evolucao', { evolucaoId, pacienteId, files: selected });
    if (!res?.success) {
      alert(res?.message || 'Não foi possível anexar o documento.');
      return;
    }
    await carregarEvolucoes(pacienteId || pacienteAtual?.id);
    agdToast('s', '✅ Documento anexado', 'Arquivo vinculado ao paciente e à evolução.');
  } catch (err) {
    console.error('Erro ao anexar documento:', err);
    alert('Erro ao anexar documento.');
  }
}

async function visualizarDocumentoEvolucao(documentoId) {
  const painel = document.getElementById(`doc-preview-${documentoId}`);
  if (!painel) return;

  // Clicou de novo com o painel já aberto: só fecha.
  if (!painel.classList.contains('hidden')) {
    painel.classList.add('hidden');
    painel.innerHTML = '';
    return;
  }

  painel.classList.remove('hidden');
  painel.innerHTML = '<div class="evolution-document-preview-loading">Carregando pré-visualização...</div>';

  try {
    const doc = await ipcRenderer.invoke('obter-conteudo-documento-evolucao', documentoId);
    if (!doc || !doc.base64) throw new Error(doc?.message || 'Não foi possível carregar o documento.');

    const byteChars = atob(doc.base64);
    const byteNumbers = new Array(byteChars.length);
    for (let i = 0; i < byteChars.length; i++) byteNumbers[i] = byteChars.charCodeAt(i);
    const blob = new Blob([new Uint8Array(byteNumbers)], { type: doc.mime_type });
    const url = URL.createObjectURL(blob);

    if (String(doc.mime_type || '').startsWith('image/')) {
      painel.innerHTML = `<img src="${url}" alt="${esc(doc.nome_original || 'Documento')}">`;
    } else if (doc.mime_type === 'application/pdf') {
      painel.innerHTML = `<iframe src="${url}" title="${esc(doc.nome_original || 'Documento')}"></iframe>`;
    } else {
      painel.innerHTML = `<div class="evolution-document-preview-loading">Pré-visualização não disponível para este tipo de arquivo. Use "Baixar".</div>`;
    }
  } catch (err) {
    console.error('Erro ao visualizar documento:', err);
    painel.innerHTML = `<div class="evolution-document-preview-loading">Erro ao carregar: ${esc(err.message || 'falha desconhecida')}</div>`;
  }
}

async function baixarDocumentoEvolucao(documentoId) {
  const res = await ipcRenderer.invoke('baixar-documento-evolucao', documentoId);
  if (!res?.success && res?.message !== 'Cancelado.') alert(res?.message || 'Não foi possível baixar o documento.');
}

async function excluirDocumentoEvolucao(documentoId) {
  if (!confirm('Excluir este documento anexado? Essa ação não pode ser desfeita.')) return;
  try {
    const res = await ipcRenderer.invoke('excluir-documento-evolucao', documentoId);
    if (!res?.success) {
      alert(res?.message || 'Não foi possível excluir o documento.');
      return;
    }
    await carregarEvolucoes(pacienteAtual?.id);
    agdToast('s', '🗑️ Documento excluído', 'O arquivo foi removido.');
  } catch (err) {
    console.error('Erro ao excluir documento:', err);
    alert('Erro ao excluir documento.');
  }
}

async function deletarEvolucao(id) {
  if (!confirm('Excluir esta evolução?')) return;
  await ipcRenderer.invoke('deletar-evolucao', id);
  carregarEvolucoes(pacienteAtual.id);
}

function limparFormEvolucao() {
  document.getElementById('evolucao-id').value = '';
  document.getElementById('data_atendimento').value = '';
  document.getElementById('objetivo_consulta_evolucao').value = '';
  document.getElementById('relato_evolucao').value = '';
  document.getElementById('intervencoes_realizadas').value = '';
  document.getElementById('tarefas_casa').value = '';
  document.getElementById('objetivos_proxima_sessao').value = '';
  document.getElementById('encaminhamentos_evolucao').value = '';
}

function voltarListaPacientes() {
  showSection('lista-pacientes', document.getElementById('menu-lista'));
  pacienteAtual = null; anamneseAtual = null;
}


// ══ EXPORTAR PDF ═══════════════════════════════════════════
async function exportarPDF(btn) {
  if (!pacienteAtual) { alert('Nenhum paciente aberto.'); return; }
  if (btn) btn.dataset.textoCarregando = 'Gerando PDF...';
  await comBotaoCarregando(btn, async () => {
  await salvarAnamneseSilencioso();
  const dados = await ipcRenderer.invoke('obter-dados-pdf', pacienteAtual.id);
  if (!dados.success) { alert('Erro ao obter dados: ' + dados.message); return; }
  const { paciente, anamnese, evolucoes, configs, logoBase64, dynamicQuestions } = dados;
  const html = gerarHTMLPDF(paciente, anamnese, evolucoes, configs, logoBase64, dynamicQuestions || { paciente: [], anamnese: [] });
  const nomeBase = String(paciente.nome_completo || 'paciente').trim().replace(/[\\/:*?"<>|]+/g, '-');
  const res = await ipcRenderer.invoke('exportar-pdf-prontuario', {
    htmlContent: html,
    suggestedName: `prontuario-${nomeBase}.pdf`
  });
  if (!res?.success) {
    if (res?.canceled) return;
    alert('Erro ao salvar PDF: ' + (res?.message || 'Falha desconhecida.'));
    return;
  }
  agdToast('s', '✅ PDF salvo', res.filePath || 'Arquivo exportado com sucesso.');
  });
}

function campoOuVazio(label, valor) {
  if (!valor || String(valor).trim() === '') return '';
  return `<div class="pdf-campo"><span class="pdf-label">${label}:</span> <span class="pdf-valor">${valor}</span></div>`;
}
function textareaPDF(label, valor) {
  if (!valor || String(valor).trim() === '') return '';
  return `<div class="pdf-textarea"><span class="pdf-label">${label}:</span><span class="pdf-valor">${valor}</span></div>`;
}
function secaoPDF(titulo, campos) {
  const linhas = campos.filter(Boolean).join('');
  if (!linhas) return '';
  return `<div class="pdf-secao"><h3>${titulo}</h3>${linhas}</div>`;
}
function secaoPDFGrid(titulo, campos) {
  const linhas = campos.filter(Boolean).join('');
  if (!linhas) return '';
  return `<div class="pdf-secao"><h3>${titulo}</h3><div class="section-grid">${linhas}</div></div>`;
}
function formatarCPFPDF(cpf) {
  if (!cpf) return '';
  return String(cpf).replace(/\D/g,'').replace(/(\d{3})(\d{3})(\d{3})(\d{2})/,'$1.$2.$3-$4');
}
function formatarDataPDF(data) {
  if (!data) return '';
  const parts = String(data).split('-');
  if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
  return data;
}

function gerarSecoesPerguntasDinamicasPDF(prefixoTitulo, perguntas = [], respostasRaw = {}) {
  const respostas = dynamicParseJson(respostasRaw, respostasRaw && typeof respostasRaw === 'object' ? respostasRaw : {});
  const grouped = dynamicNormalizeQuestions(perguntas).reduce((acc, question) => {
    const value = respostas[String(question.id)] ?? '';
    if (String(value || '').trim() === '') return acc;
    const categoria = question.categoria || 'Geral';
    if (!acc[categoria]) acc[categoria] = [];
    acc[categoria].push({ question, value });
    return acc;
  }, {});

  return Object.entries(grouped).map(([categoria, items]) => {
    const campos = items.map(({ question, value }) => {
      if (question.tipo === 'textarea') return textareaPDF(question.pergunta, value);
      return campoOuVazio(question.pergunta, value);
    });
    return secaoPDF(`${prefixoTitulo} • ${categoria}`, campos);
  }).join('');
}

function gerarHTMLPDF(paciente, anamnese, evolucoes, configs, logoBase64, dynamicQuestions = { paciente: [], anamnese: [] }) {
  const an = anamnese || {};
  const clinicaNome  = configs.clinica_nome || '';
  const clinicaEnd   = configs.clinica_endereco || '';
  const clinicaTel   = configs.clinica_telefone || '';
  const clinicaEmail = configs.clinica_email || '';
  const clinicaSite  = configs.clinica_site || '';
  const profNome = an.nome_psicologo || configs.prof_nome || '';
  const profCRP  = an.crp || configs.prof_crp || '';
  const profLocal= an.local_assinatura || configs.prof_local || '';
  const dataImpressao = new Date().toLocaleDateString('pt-BR');
  const valorSessao = paciente.valor_sessao ? `R$ ${Number(paciente.valor_sessao).toFixed(2).replace('.', ',')}` : '';
  const contatoClinica = [clinicaEnd, clinicaTel, clinicaEmail, clinicaSite].filter(Boolean).join(' • ');

  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>Prontuário – ${paciente.nome_completo}</title><style>
*{margin:0;padding:0;box-sizing:border-box}
@page{size:A4;margin:1.2cm 1.6cm 2cm}
body{font-family:'Segoe UI',Arial,sans-serif;background:#fff;color:#1f2937;-webkit-print-color-adjust:exact;print-color-adjust:exact}

/* ══ ESTRUTURA: tabela com thead repetível ══
   O thead de uma table se repete em cada página no Chromium/Electron.
   É o único mecanismo 100% confiável para cabeçalho em PDF. */
.pdf-table{
  width:100%;
  border-collapse:collapse;
  table-layout:fixed;
}

/* ── CABEÇALHO (thead repete em cada página) ── */
.pdf-thead{}
.pdf-thead td{
  padding:0;
  /* Sem border aqui — usamos div interna para controlar visual */
}
.header-inner{
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:center;
  text-align:center;
  gap:3px;
  padding:10px 0 10px;
  border-bottom:2px solid #dbe4ec;
  background:#fff;
  -webkit-print-color-adjust:exact;
  print-color-adjust:exact;
}
.h-logo img{max-height:60px;max-width:180px;object-fit:contain}
.h-logo .logo-emoji{font-size:42px}
.h-nome{font-size:13pt;font-weight:800;color:#0f172a;line-height:1.1}
.h-contato{font-size:8pt;color:#475569;line-height:1.4}
.h-conf{font-size:7pt;color:#94a3b8;letter-spacing:.5px;text-transform:uppercase;margin-top:1px}

/* ── SEPARADOR pós-cabeçalho (garante respiro visual) ── */
.header-spacer{height:18px}

/* ── RODAPÉ (tfoot repete em cada página) ── */
.pdf-tfoot{}
.pdf-tfoot td{padding:0}
.footer-inner{
  border-top:1px solid #dbe4ec;
  display:flex;
  align-items:center;
  justify-content:space-between;
  padding:7px 0;
  font-size:7.5pt;
  color:#94a3b8;
  background:#fff;
  -webkit-print-color-adjust:exact;
  print-color-adjust:exact;
}

/* ── CONTEÚDO ── */
.pdf-tbody td{
  padding:0;
  vertical-align:top;
}
.doc-body{padding:0 0 28px}

/* Título principal */
.prontuario-title{font-size:18pt;font-weight:800;color:#0f172a;text-align:center;margin:14px 0 4px;letter-spacing:.2px}

/* Resumo 4 cards */
.patient-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-top:16px}
.summary-card{background:linear-gradient(180deg,#f8fbff,#f3f7fb);border:1px solid #dbe4ec;border-radius:14px;padding:10px 12px;min-height:72px}
.summary-label{font-size:8px;font-weight:800;text-transform:uppercase;letter-spacing:.9px;color:#64748b;margin-bottom:4px}
.summary-value{font-size:10.5pt;font-weight:700;color:#0f172a;line-height:1.4;word-break:break-word}

/* Seções */
.pdf-secao{margin-top:16px;break-inside:avoid-page}
.pdf-secao h3{font-size:9.5pt;font-weight:800;color:#0f172a;text-transform:uppercase;letter-spacing:.8px;padding-bottom:7px;margin-bottom:10px;border-bottom:1px solid #dbe4ec;position:relative}
.pdf-secao h3::before{content:'';position:absolute;left:0;bottom:-1px;width:60px;height:3px;border-radius:999px;background:linear-gradient(90deg,#1d4ed8,#7ab5a2)}
.risk-section h3::before{background:linear-gradient(90deg,#dc2626,#fb7185)}

/* Grid 3 colunas */
.section-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 14px}
.pdf-campo{line-height:1.5;padding:5px 0;border-bottom:1px dashed #edf2f7}
.pdf-label{display:block;font-size:8px;font-weight:800;text-transform:uppercase;letter-spacing:.7px;color:#64748b;margin-bottom:2px}
.pdf-valor{display:block;color:#0f172a;font-size:9.5pt}

/* Textareas */
.pdf-textarea{margin-top:7px}
.pdf-textarea .pdf-label{display:block;font-size:8px;font-weight:800;text-transform:uppercase;letter-spacing:.7px;color:#64748b;margin-bottom:4px}
.pdf-textarea .pdf-valor{display:block;background:#f8fafc;border:1px solid #e2e8f0;padding:8px 12px;border-radius:10px;white-space:pre-wrap;line-height:1.6;color:#111827;min-height:38px;font-size:9.5pt}

/* Evoluções */
.evolucao-bloco{margin-top:10px;padding:12px 14px;border-radius:14px;border:1px solid #dbe4ec;background:linear-gradient(180deg,#fff,#f8fbff);break-inside:avoid-page}
.evolucao-topo{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.evolucao-data{display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border-radius:999px;background:#eff6ff;color:#1d4ed8;font-size:9pt;font-weight:800}
.evolucao-objetivo{margin-bottom:7px;padding:8px 10px;border-radius:10px;background:#f0fdf4;border:1px solid #d1fae5;color:#166534;font-size:9pt;line-height:1.5}
.evolucao-relato{white-space:pre-wrap;font-size:9.5pt;line-height:1.65;color:#111827}
.doc-badge-sm{display:inline-flex;align-items:center;padding:5px 10px;border-radius:999px;background:#f8fafc;color:#0f172a;border:1px solid #dbe4ec;font-size:8px;font-weight:800;text-transform:uppercase}

/* Rodapé do documento (assinatura) */
.doc-footer{margin-top:32px;padding-top:16px;border-top:2px solid #dbe4ec;display:flex;flex-direction:column;align-items:center;gap:14px}
.footer-note{font-size:8.5pt;color:#64748b;line-height:1.6;text-align:center}
.assinatura-bloco{text-align:center}
.assinatura-linha{border-bottom:1.5px solid #475569;width:200px;margin:32px auto 7px}
.assinatura-nome{font-size:9.5pt;font-weight:800;color:#0f172a}
.assinatura-crp{font-size:8.5pt;color:#475569;margin-top:2px}

.no-print{display:block}
.btn-imprimir{margin:0 auto 18px;display:block;padding:11px 26px;background:#1d4ed8;color:#fff;border:none;border-radius:999px;font-size:12pt;font-weight:700;cursor:pointer}
@media print{
  .btn-imprimir{display:none!important}
  .no-print{display:none!important}
}
</style></head><body>

<button class="btn-imprimir no-print" onclick="window.print()">🖨️ Imprimir</button>

<!-- ══ TABELA MESTRE: thead/tfoot repetem em cada página ══ -->
<table class="pdf-table">

  <!-- CABEÇALHO — repete em todas as páginas -->
  <thead class="pdf-thead">
    <tr>
      <td>
        <div class="header-inner">
          <div class="h-logo">${logoBase64 ? `<img src="${logoBase64}" alt="Logo">` : '<span class="logo-emoji">🧠</span>'}</div>
          <div class="h-nome">${clinicaNome || 'Registro Clínico'}</div>
          ${contatoClinica ? `<div class="h-contato">${contatoClinica}</div>` : ''}
          <div class="h-conf">Documento Clínico Confidencial</div>
        </div>
        <!-- Espaçador que garante respiro após o cabeçalho em cada página -->
        <div class="header-spacer"></div>
      </td>
    </tr>
  </thead>

  <!-- RODAPÉ — repete em todas as páginas -->
  <tfoot class="pdf-tfoot">
    <tr>
      <td>
        <div class="footer-inner">
          <span>${clinicaNome ? clinicaNome + ' — ' : ''}Gerado em ${dataImpressao}</span>
          <span>Documento confidencial</span>
        </div>
      </td>
    </tr>
  </tfoot>

  <!-- CONTEÚDO PRINCIPAL -->
  <tbody class="pdf-tbody">
    <tr>
      <td>
        <div class="doc-body">

          <div class="prontuario-title">Prontuário Psicológico</div>

          <div class="patient-summary">
            <div class="summary-card"><div class="summary-label">Paciente</div><div class="summary-value">${paciente.nome_completo || '—'}</div></div>
            <div class="summary-card"><div class="summary-label">CPF</div><div class="summary-value">${formatarCPFPDF(paciente.cpf) || '—'}</div></div>
            <div class="summary-card"><div class="summary-label">Idade / Sexo</div><div class="summary-value">${[paciente.idade ? `${paciente.idade} anos` : '', paciente.sexo || ''].filter(Boolean).join(' • ') || '—'}</div></div>
            <div class="summary-card"><div class="summary-label">Valor da sessão</div><div class="summary-value">${valorSessao || '—'}</div></div>
          </div>

          ${secaoPDFGrid('Identificação pessoal', [
            campoOuVazio('Nome completo', paciente.nome_completo),
            campoOuVazio('CPF', formatarCPFPDF(paciente.cpf)),
            campoOuVazio('Data de nascimento', formatarDataPDF(paciente.data_nascimento)),
            campoOuVazio('Idade', paciente.idade ? paciente.idade + ' anos' : ''),
            campoOuVazio('Sexo', paciente.sexo),
            campoOuVazio('Apelido', paciente.apelido),
            campoOuVazio('Filhos', paciente.filhos + (paciente.quantidade_filhos ? ' – ' + paciente.quantidade_filhos : '')),
            campoOuVazio('Estado civil', paciente.estado_civil),
            campoOuVazio('Escolaridade', paciente.escolaridade),
            campoOuVazio('Profissão', paciente.profissao_atual),
            campoOuVazio('Telefone', paciente.telefone),
            campoOuVazio('Contato de emergência', paciente.contato_emergencia),
            campoOuVazio('Nome do contato de emergência', paciente.nome_contato_emergencia),
            valorSessao ? campoOuVazio('Valor da sessão', valorSessao) : ''
          ])}

          ${gerarSecoesPerguntasDinamicasPDF('Cadastro complementar', dynamicQuestions?.paciente || [], paciente.dynamic_answers_json || {})}

          ${anamnese ? `
            ${secaoPDF('Queixa principal', [textareaPDF('Queixa principal', an.queixa_principal), textareaPDF('Início da queixa', an.inicio_queixa), campoOuVazio('Como começou', an.como_comecou), textareaPDF('Mudanças observadas', an.mudancas_observadas), textareaPDF('Principais sintomas', an.principais_sintomas)])}
            ${secaoPDF('Queixas cognitivas e afetivo-emocionais', [campoOuVazio('Queixas cognitivas', an.queixas_cognitivas), textareaPDF('Detalhe cognitivo', an.detalhes_cognitivas), campoOuVazio('Queixas afetivo-emocionais', an.queixas_afetivo_emocionais), textareaPDF('Detalhe afetivo-emocional', an.detalhes_afetivo_emocionais), campoOuVazio('Psicomotricidade', an.psicomotricidade)])}
            ${secaoPDF('Hábitos e rotina', [textareaPDF('Hábitos e rotina', an.habitos_rotina), textareaPDF('Saúde física', an.estado_saude_fisica)])}
            ${secaoPDF('Histórico familiar', [textareaPDF('Histórico familiar', an.historico_familiar), campoOuVazio('Alguém doente na família', an.alguem_doente_familia), campoOuVazio('Qual doença', an.qual_doenca_familia), campoOuVazio('Histórico de transtorno mental familiar', an.historico_transtorno_mental_familia), textareaPDF('Vícios na família', an.vicios_familia)])}
            ${secaoPDF('Avaliação de risco', [campoOuVazio('Automutilação', an.automutilacao), textareaPDF('Motivo automutilação', an.motivo_automutilacao), campoOuVazio('Pensamento suicida', an.pensamento_suicida), textareaPDF('Motivo do pensamento suicida', an.motivo_pensamento_suicida), textareaPDF('Detalhes de tentativas / risco', an.detalhes_tentativa_suicidio)]).replace('class="pdf-secao"', 'class="pdf-secao risk-section"')}
            ${secaoPDF('Saúde física', [campoOuVazio('Possui doença', an.possui_doenca), campoOuVazio('Qual doença', an.qual_doenca), campoOuVazio('Cirurgia', an.cirurgia), campoOuVazio('Hospitalizado', an.hospitalizado), campoOuVazio('Dorme bem', an.dorme_bem), campoOuVazio('Sono de qualidade', an.sono_qualidade), textareaPDF('Última consulta médica', an.ultima_consulta_medica)])}
            ${secaoPDF('Medicamentos e substâncias', [campoOuVazio('Usa medicamento', an.usa_medicamento), textareaPDF('Quais medicamentos', an.quais_medicamentos), campoOuVazio('Fuma', an.fuma), campoOuVazio('Bebida alcoólica', an.bebe_alcool), campoOuVazio('Outras drogas', an.outras_drogas)])}
            ${secaoPDF('Conduta social', [textareaPDF('Como se vê', an.como_se_ve), textareaPDF('Relacionamento familiar e social', an.relacionamento_social), textareaPDF('Situações de irritação', an.situacoes_irritacao), textareaPDF('Atividades de lazer', an.atividades_lazer), campoOuVazio('Religião / crença', an.religiao)])}
            ${secaoPDF('Hipótese diagnóstica e resumo da sessão', [textareaPDF('Hipótese diagnóstica', an.hipotese_diagnostica), campoOuVazio('Data da sessão', formatarDataPDF(an.data_sessao)), textareaPDF('Objetivo da sessão', an.objetivo_sessao), textareaPDF('Resultados obtidos', an.resultados_obtidos), textareaPDF('Resumo da sessão', an.resumo_sessao), textareaPDF('Informações complementares', an.informacoes_complementares)])}
            ${gerarSecoesPerguntasDinamicasPDF('Anamnese complementar', dynamicQuestions?.anamnese || [], an.dynamic_answers_json || {})}
          ` : ''}

          ${evolucoes && evolucoes.length > 0 ? `<div class="pdf-secao"><h3>Histórico de atendimentos (${evolucoes.length} consulta${evolucoes.length !== 1 ? 's' : ''})</h3>${evolucoes.map(e => `<div class="evolucao-bloco"><div class="evolucao-topo"><div class="evolucao-data">📅 ${formatarDataPDF(e.data_atendimento)}</div><div class="doc-badge-sm">Evolução clínica</div></div>${e.objetivo_consulta ? `<div class="evolucao-objetivo"><strong>🎯 Objetivo da consulta:</strong> ${esc(e.objetivo_consulta)}</div>` : ''}<div class="evolucao-relato">${esc(e.relato)}</div>${e.intervencoes_realizadas ? `<div class="evolucao-objetivo"><strong>🛠️ Intervenções realizadas:</strong> ${esc(e.intervencoes_realizadas)}</div>` : ''}${e.tarefas_casa ? `<div class="evolucao-objetivo"><strong>🏠 Tarefas de casa:</strong> ${esc(e.tarefas_casa)}</div>` : ''}${e.objetivos_proxima_sessao ? `<div class="evolucao-objetivo"><strong>🎯 Objetivos para próxima sessão:</strong> ${esc(e.objetivos_proxima_sessao)}</div>` : ''}${e.encaminhamentos ? `<div class="evolucao-objetivo"><strong>➡️ Encaminhamentos:</strong> ${esc(e.encaminhamentos)}</div>` : ''}</div>`).join('')}</div>` : ''}

          <div class="doc-footer">
            ${profNome ? `<div class="assinatura-bloco"><div class="assinatura-linha"></div><div class="assinatura-nome">${profNome}</div>${profCRP ? `<div class="assinatura-crp">CRP ${profCRP}</div>` : ''}${profLocal ? `<div class="assinatura-crp">${profLocal}</div>` : ''}</div>` : ''}
            <div class="footer-note">Documento gerado em ${dataImpressao}. Uso restrito ao acompanhamento clínico e ao arquivamento profissional.</div>
          </div>

        </div>
      </td>
    </tr>
  </tbody>

</table>
</body></html>`;
}

// ══ CONFIGURAÇÕES ══════════════════════════════════════════
async function carregarLogoSidebar() {
  try {
    const logo = await ipcRenderer.invoke('obter-logo');
    const wrap = document.getElementById('sidebar-logo');
    const loginWrap = document.getElementById('login-logo-wrap');
    if (logo && wrap) {
      wrap.innerHTML = `<img src="${logo}" alt="Logo" style="max-width:120px;max-height:50px;object-fit:contain;border-radius:6px;">`;
    }
    if (logo && loginWrap) {
      loginWrap.innerHTML = `<img src="${logo}" alt="Logo" style="max-width:160px;max-height:72px;object-fit:contain;border-radius:8px;margin-bottom:10px;">`;
    }
    if (logo) { agdCfg.logo = logo; }
  } catch(e) {}
}

async function carregarConfiguracoes() {
  try {
    const configs = await ipcRenderer.invoke('obter-todas-configs');
    ['clinica_nome','clinica_endereco','clinica_telefone','clinica_email','clinica_site','prof_nome','prof_crp','prof_local'].forEach(k => {
      const el = document.getElementById('cfg-' + k);
      if (el && configs[k]) el.value = configs[k];
    });
    const logo = await ipcRenderer.invoke('obter-logo');
    if (logo) {
      const prev = document.getElementById('logoPrev');
      if (prev) { prev.src = logo; prev.classList.remove('hidden'); }
      const hint = document.getElementById('logoHint');
      if (hint) hint.style.display = 'none';
    }
    const waEl = document.getElementById('cfWaMsg');
    const bdayEl = document.getElementById('cfBdayMsg');
    if (waEl) waEl.value = agdCfg.waMsg || '';
    if (bdayEl) bdayEl.value = agdCfg.bdayMsg || '';
    if (usuarioLogado) {
      const el = document.getElementById('cfg-usuario-atual');
      if (el) el.textContent = `${usuarioLogado.usuario} · ${usuarioLogado.role === 'admin' ? 'Administrador geral' : 'Usuário comum'}`;
    }
    if (usuarioLogado?.role === 'admin') {
      await listarUsuarios();
      await carregarStatusPlano();
    }
    if (!isReceptionUser()) {
      cancelarEdicaoPerguntaDinamica();
      await carregarPerguntasDinamicasConfiguracao(dynamicConfigContext);
    }
  } catch (err) { console.error('Erro ao carregar configs:', err); }
}

async function salvarConfiguracoes() {
  try {
    for (const k of ['clinica_nome','clinica_endereco','clinica_telefone','clinica_email','clinica_site','prof_nome','prof_crp','prof_local']) {
      const el = document.getElementById('cfg-' + k);
      if (el) await ipcRenderer.invoke('salvar-config', { chave: k, valor: el.value });
    }
    agdCfg.clinic = document.getElementById('cfg-clinica_nome')?.value || '';
    agdCfg.prof   = document.getElementById('cfg-prof_nome')?.value || '';
    saveAgdCfg();
    await carregarLogoSidebar();
    agdToast('s', '✅ Configurações salvas', '');
  } catch { alert('Erro ao salvar configurações.'); }
}

document.getElementById('form-dynamic-question')?.addEventListener('submit', salvarPerguntaDinamicaConfig);

function saveWaMsgs() {
  agdCfg.waMsg   = document.getElementById('cfWaMsg')?.value.trim() || '';
  agdCfg.bdayMsg = document.getElementById('cfBdayMsg')?.value.trim() || '';
  saveAgdCfg();
  agdToast('s', 'Mensagens salvas', '');
}

function handleLogoUpload(e) {
  const file = e.target.files[0]; if (!file) return;
  const reader = new FileReader();
  reader.onload = async (ev) => {
    const base64 = ev.target.result;
    const res = await ipcRenderer.invoke('salvar-logo', base64);
    if (res.success) {
      const prev = document.getElementById('logoPrev');
      if (prev) { prev.src = base64; prev.classList.remove('hidden'); }
      const hint = document.getElementById('logoHint');
      if (hint) hint.style.display = 'none';
      agdCfg.logo = base64; saveAgdCfg();
      await carregarLogoSidebar();
      agdToast('s', '✅ Logo salvo', '');
    } else { alert('Erro ao salvar logo: ' + res.message); }
  };
  reader.readAsDataURL(file);
}

function removerLogoConfig() {
  if (!confirm('Remover o logo da clínica?')) return;
  ipcRenderer.invoke('salvar-logo', '');
  const prev = document.getElementById('logoPrev');
  if (prev) { prev.src = ''; prev.classList.add('hidden'); }
  const hint = document.getElementById('logoHint');
  if (hint) hint.style.display = '';
  agdCfg.logo = ''; saveAgdCfg();
  const wrap = document.getElementById('sidebar-logo');
  if (wrap) wrap.innerHTML = `<div class="logo-placeholder">🏥</div>`;
  agdToast('s', 'Logo removido', '');
}

async function alterarUsuarioConfig() {
  const novoEmail = document.getElementById('cfg-novo-usuario').value.trim().toLowerCase();
  const senhaConf = document.getElementById('cfg-senha-conf-usuario').value;
  const errDiv = document.getElementById('cfg-usuario-erro');
  const sucDiv = document.getElementById('cfg-usuario-suc');
  errDiv.style.display = 'none'; sucDiv.style.display = 'none';
  if (!novoEmail) { errDiv.textContent = 'Informe o novo e-mail.'; errDiv.style.display = 'block'; return; }
  if (!isValidEmail(novoEmail)) { errDiv.textContent = 'Informe um e-mail válido.'; errDiv.style.display = 'block'; return; }
  if (!senhaConf) { errDiv.textContent = 'Confirme com sua senha atual.'; errDiv.style.display = 'block'; return; }
  const res = await ipcRenderer.invoke('alterar-usuario', { usuarioId: usuarioLogado.id, novoEmail, senha: senhaConf });
  if (!res.success) { errDiv.textContent = res.message; errDiv.style.display = 'block'; return; }
  usuarioLogado.usuario = novoEmail;
  document.getElementById('cfg-usuario-atual').textContent = `${novoEmail} · ${usuarioLogado.role === 'admin' ? 'Administrador geral' : 'Usuário comum'}`;
  document.getElementById('cfg-novo-usuario').value = '';
  document.getElementById('cfg-senha-conf-usuario').value = '';
  sucDiv.textContent = '✅ E-mail alterado!'; sucDiv.style.display = 'block';
  setTimeout(() => sucDiv.style.display = 'none', 3000);
}

async function alterarSenhaConfig() {
  const senhaAtual = document.getElementById('cfg-senha-atual').value;
  const novaSenha  = document.getElementById('cfg-nova-senha').value;
  const confirmar  = document.getElementById('cfg-confirmar-senha').value;
  const errDiv = document.getElementById('cfg-senha-erro');
  const sucDiv = document.getElementById('cfg-senha-suc');
  errDiv.style.display = 'none'; sucDiv.style.display = 'none';
  if (novaSenha.length < 6) { errDiv.textContent = 'A nova senha deve ter pelo menos 6 caracteres.'; errDiv.style.display = 'block'; return; }
  if (novaSenha !== confirmar) { errDiv.textContent = 'Nova senha e confirmação não coincidem.'; errDiv.style.display = 'block'; return; }
  const res = await ipcRenderer.invoke('alterar-senha', { usuarioId: usuarioLogado.id, senhaAtual, novaSenha });
  if (!res.success) { errDiv.textContent = res.message; errDiv.style.display = 'block'; return; }
  ['cfg-senha-atual','cfg-nova-senha','cfg-confirmar-senha'].forEach(id => document.getElementById(id).value = '');
  sucDiv.textContent = '✅ Senha alterada!'; sucDiv.style.display = 'block';
  setTimeout(() => sucDiv.style.display = 'none', 3000);
}

// ══ BACKUP ════════════════════════════════════════════════
async function exportarBackup() {
  await agdPersistNow().catch(() => {});
  const res = await ipcRenderer.invoke('exportar-backup', { pacs: agdPacs, apts: agdApts, cfg: agdCfg });
  if (res.success) agdToast('s', '✅ Backup exportado', res.path || '');
  else if (res.message !== 'Cancelado.') alert('Erro: ' + res.message);
}

async function importarBackup() {
  if (!confirm('⚠️ Importar um backup irá SUBSTITUIR todos os dados atuais.\n\nDeseja continuar?')) return;
  const res = await ipcRenderer.invoke('importar-backup');
  if (res.success) {
    agdToast('s', '✅ Backup importado', 'Reiniciando...');
    setTimeout(() => location.reload(), 2000);
  } else if (res.message !== 'Cancelado.') {
    alert('Erro ao importar: ' + res.message);
  }
}


// ══════════════════════════════════════════════════════════
//  FINANCEIRO — PAGAMENTOS
// ══════════════════════════════════════════════════════════

async function carregarPacientesFinanceiro() {
  try {
    finPacientesList = await obterPacientesComCache();
    // preencher datalist
    const dl = document.getElementById('pag-pac-list');
    if (dl) {
      dl.innerHTML = '';
      finPacientesList.forEach(p => {
        const op = document.createElement('option');
        op.value = p.nome_completo;
        op.setAttribute('data-id', p.id);
        dl.appendChild(op);
      });
    }
  } catch(e) {}
}

function preencherIdPacientePag() {
  const nome = document.getElementById('pag-paciente-nome').value;
  const pac = finPacientesList.find(p => p.nome_completo === nome);
  document.getElementById('pag-paciente-id').value = pac ? pac.id : '';
}

function finObterFiltroAtual() {
  const filtroEl = document.getElementById('fin-mes-filtro');
  const filtro = filtroEl ? filtroEl.value : '';
  let ano = null, mes = null;
  if (filtro && filtro.length === 7) [ano, mes] = filtro.split('-');
  const competencia = filtro || new Date().toISOString().slice(0, 7);
  return { filtro, ano, mes, competencia };
}

function finFormatMoney(valor) {
  return `R$ ${Number(valor || 0).toFixed(2).replace('.', ',')}`;
}

function finSyncDespesaOutro() {
  const outros = document.querySelector('input[name="desp-categoria"][value="Outros"]');
  const campo = document.getElementById('desp-categoria-outros');
  if (!campo) return;
  const ativo = !!(outros && outros.checked);
  campo.classList.toggle('hidden', !ativo);
  if (!ativo) campo.value = '';
}

function finCategoriaDespesaSelecionada() {
  const radio = document.querySelector('input[name="desp-categoria"]:checked');
  if (!radio) return '';
  if (radio.value === 'Outros') {
    return document.getElementById('desp-categoria-outros').value.trim();
  }
  return radio.value;
}

function finRenderPagamentos(pagamentos) {
  const container = document.getElementById('fin-lista-pagamentos');
  if (!container) return;
  if (!pagamentos.length) {
    container.innerHTML = `<div class="empty-state"><span>💰</span><p>Nenhum pagamento encontrado para o período.</p></div>`;
    return;
  }
  const ordenados = [...pagamentos].sort((a, b) => (b.data_pagamento || '').localeCompare(a.data_pagamento || ''));
  const LIMITE_VISIVEL = 5;
  const visiveis = ordenados.slice(0, LIMITE_VISIVEL);
  const ocultos = ordenados.slice(LIMITE_VISIVEL);

  const tipoLabel = { sessao: '💆 Sessão', avaliacao: '📋 Avaliação', outro: '📦 Outro' };
  const linhaPagamento = (pg) => `
            <tr class="${pg.recibo_gerado ? 'fin-row-ok' : ''}">
              <td>${formatarDataPDF(pg.data_pagamento)}</td>
              <td>${esc(pg.pac_nome || pg.paciente_nome || '—')}</td>
              <td>${tipoLabel[pg.tipo] || esc(pg.tipo || '—')}</td>
              <td class="fin-value-in">${finFormatMoney(pg.valor)}</td>
              <td class="fin-cell-text">${esc(pg.descricao || '—')}</td>
              <td>${pg.recibo_gerado ? '<span style="color:var(--success)">✅</span>' : '—'}</td>
              <td>
                <div class="fin-actions-inline">
                  <button class="btn btn-warn btn-sm" onclick="editarPagamento('${pg.id}')" title="Editar">✏️</button>
                  <button class="btn btn-danger btn-sm" onclick="deletarPagamento('${pg.id}')" title="Excluir">🗑️</button>
                </div>
              </td>
            </tr>`;

  container.innerHTML = `
    <div class="fin-table-wrap">
      <table class="fin-table">
        <thead>
          <tr>
            <th>Data</th><th>Paciente</th><th>Tipo</th><th>Valor</th><th>Descrição</th><th>Recibo</th><th>Ações</th>
          </tr>
        </thead>
        <tbody>${visiveis.map(linhaPagamento).join('')}</tbody>
        ${ocultos.length ? `<tbody id="fin-pagamentos-extras" class="hidden">${ocultos.map(linhaPagamento).join('')}</tbody>` : ''}
      </table>
      ${ocultos.length ? `
        <button type="button" class="fin-toggle-mais" id="fin-toggle-pagamentos" onclick="finAlternarPagamentosExtras()">
          <span id="fin-toggle-pagamentos-seta">▼</span> Ver mais ${ocultos.length} pagamento${ocultos.length > 1 ? 's' : ''}
        </button>` : ''}
    </div>`;
}

function finAlternarPagamentosExtras() {
  const extras = document.getElementById('fin-pagamentos-extras');
  const seta = document.getElementById('fin-toggle-pagamentos-seta');
  const btn = document.getElementById('fin-toggle-pagamentos');
  if (!extras) return;
  const abrindo = extras.classList.contains('hidden');
  extras.classList.toggle('hidden');
  if (seta) seta.textContent = abrindo ? '▲' : '▼';
  if (btn) {
    const qtd = extras.querySelectorAll('tr').length;
    btn.lastChild.textContent = abrindo ? ` Ver menos` : ` Ver mais ${qtd} pagamento${qtd > 1 ? 's' : ''}`;
  }
}

function finRenderRecebimentos(recebimentos, competencia) {
  const container = document.getElementById('fin-lista-recebimentos');
  if (!container) return;
  if (!recebimentos.length) {
    container.innerHTML = `<div class="empty-state"><span>✅</span><p>Nenhum item pendente em A Receber nesta competência.</p></div>`;
    return;
  }
  container.innerHTML = `
    <div class="fin-table-wrap">
      <table class="fin-table">
        <thead>
          <tr>
            <th>Paciente</th><th>Consulta</th><th>Valor</th><th>Descrição</th><th>Ações</th>
          </tr>
        </thead>
        <tbody>
          ${recebimentos.map(item => {
            const descId = `fin-rec-desc-${item.id}`;
            const dataConsulta = item.data_agendamento ? formatarDataPDF(item.data_agendamento) : '—';
            const horaConsulta = item.hora_agendamento || '—';
            return `
              <tr>
                <td>
                  <div style="font-weight:700">${esc(item.paciente_nome || '—')}</div>
                  <div style="font-size:11px;color:var(--text2)">${item.paciente_cpf ? '🪪 ' + esc(formatarCPF(item.paciente_cpf)) : 'CPF não informado'}</div>
                </td>
                <td>
                  <div style="font-weight:700">${esc(dataConsulta)}</div>
                  <div style="font-size:11px;color:var(--text2)">⏰ ${esc(horaConsulta)}</div>
                </td>
                <td class="fin-value-out">${finFormatMoney(item.valor_previsto || 0)}</td>
                <td class="fin-cell-input">
                  <input type="text" id="${descId}" class="fin-inline-field" value="${esc(item.descricao || '')}" placeholder="Ex: Sessão de ${competencia}">
                </td>
                <td>
                  <div class="fin-actions-inline">
                    <button class="btn btn-outline btn-sm" onclick="salvarDescricaoRecebimento('${item.id}', this)">💾 Descrição</button>
                    <button class="btn btn-primary btn-sm" onclick="alternarRecebimentoPago('${item.id}', true, this)">✅ Marcar como Pago</button>
                  </div>
                </td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
    <div class="fin-empty-note">Ao marcar como pago, o item sai desta lista e é lançado automaticamente em Pagamentos Recebidos.</div>`;
}

function finRenderDespesas(despesas) {
  const container = document.getElementById('fin-lista-despesas');
  if (!container) return;
  if (!despesas.length) {
    container.innerHTML = `<div class="empty-state"><span>🧾</span><p>Nenhuma despesa encontrada para o período.</p></div>`;
    return;
  }
  container.innerHTML = `
    <div class="fin-table-wrap">
      <table class="fin-table">
        <thead>
          <tr>
            <th>Data</th><th>Categoria</th><th>Descrição</th><th>Valor</th><th>Ações</th>
          </tr>
        </thead>
        <tbody>
          ${despesas.map(desp => `
            <tr>
              <td>${formatarDataPDF(desp.data_despesa)}</td>
              <td>${esc(desp.categoria || '—')}</td>
              <td class="fin-cell-text">${esc(desp.descricao || '—')}</td>
              <td class="fin-value-out">${finFormatMoney(desp.valor)}</td>
              <td>
                <div class="fin-actions-inline">
                  <button class="btn btn-warn btn-sm" onclick="editarDespesa('${desp.id}')">✏️</button>
                  <button class="btn btn-danger btn-sm" onclick="deletarDespesa('${desp.id}')">🗑️</button>
                </div>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

// ══════════════════════════════════════════════════════════
//  RELATÓRIO FINANCEIRO — EXPORTAR PDF
// ══════════════════════════════════════════════════════════

let relPeriodoSelecionado = 'mes';

function selecionarPeriodoRelatorio(periodo) {
  relPeriodoSelecionado = periodo;
  ['mes','trimestre','semestre','anual'].forEach(p => {
    const el = document.getElementById('rel-opt-' + p);
    if (el) el.classList.toggle('rel-periodo-ativo', p === periodo);
  });
  // Atualizar descrição do período
  const descEl = document.getElementById('rel-periodo-descricao');
  if (!descEl) return;
  const hoje = new Date();
  const meses = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
  const fmt = d => `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`;
  let dataInicio, dataFim = new Date(hoje.getFullYear(), hoje.getMonth()+1, 0);
  if (periodo === 'mes') {
    dataInicio = new Date(hoje.getFullYear(), hoje.getMonth(), 1);
    descEl.textContent = `${meses[hoje.getMonth()]} de ${hoje.getFullYear()} (${fmt(dataInicio)} a ${fmt(dataFim)})`;
  } else if (periodo === 'trimestre') {
    dataInicio = new Date(hoje.getFullYear(), hoje.getMonth()-2, 1);
    descEl.textContent = `Últimos 3 meses (${fmt(dataInicio)} a ${fmt(dataFim)})`;
  } else if (periodo === 'semestre') {
    dataInicio = new Date(hoje.getFullYear(), hoje.getMonth()-5, 1);
    descEl.textContent = `Últimos 6 meses (${fmt(dataInicio)} a ${fmt(dataFim)})`;
  } else {
    dataInicio = new Date(hoje.getFullYear(), 0, 1);
    descEl.textContent = `Ano de ${hoje.getFullYear()} (${fmt(dataInicio)} a ${fmt(dataFim)})`;
  }
}

function abrirModalRelatorioFinanceiro() {
  relPeriodoSelecionado = 'mes';
  ['mes','trimestre','semestre','anual'].forEach(p => {
    const el = document.getElementById('rel-opt-' + p);
    if (el) el.classList.toggle('rel-periodo-ativo', p === 'mes');
  });
  selecionarPeriodoRelatorio('mes');
  document.getElementById('modal-relatorio-financeiro').style.display = 'flex';
}

function fecharModalRelatorioFinanceiro() {
  document.getElementById('modal-relatorio-financeiro').style.display = 'none';
}

function relCalcularDatas(periodo) {
  const hoje = new Date();
  let dataInicio, dataFim;
  dataFim = new Date(hoje.getFullYear(), hoje.getMonth()+1, 0);
  if (periodo === 'mes') {
    dataInicio = new Date(hoje.getFullYear(), hoje.getMonth(), 1);
  } else if (periodo === 'trimestre') {
    dataInicio = new Date(hoje.getFullYear(), hoje.getMonth()-2, 1);
  } else if (periodo === 'semestre') {
    dataInicio = new Date(hoje.getFullYear(), hoje.getMonth()-5, 1);
  } else {
    dataInicio = new Date(hoje.getFullYear(), 0, 1);
    dataFim = new Date(hoje.getFullYear(), 11, 31);
  }
  const fmt = d => d.toISOString().slice(0,10);
  const fmtBr = d => `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`;
  return { dataInicio: fmt(dataInicio), dataFim: fmt(dataFim), dataInicioBr: fmtBr(dataInicio), dataFimBr: fmtBr(dataFim) };
}

async function exportarRelatorioFinanceiroPDF() {
  const btn = document.getElementById('btn-salvar-relatorio-pdf');
  if (btn) btn.dataset.textoCarregando = 'Gerando PDF...';
  await comBotaoCarregando(btn, async () => {
  const { dataInicio, dataFim, dataInicioBr, dataFimBr } = relCalcularDatas(relPeriodoSelecionado);
  const periodoNomes = { mes: 'Último Mês', trimestre: 'Trimestre', semestre: 'Semestre', anual: 'Anual' };
  const periodoLabel = periodoNomes[relPeriodoSelecionado] || 'Período';

  try {
    const [pagamentos, despesas, configs, logoBase64] = await Promise.all([
      ipcRenderer.invoke('listar-pagamentos-periodo', { dataInicio, dataFim }),
      ipcRenderer.invoke('listar-despesas-periodo', { dataInicio, dataFim }),
      ipcRenderer.invoke('obter-todas-configs'),
      ipcRenderer.invoke('obter-logo')
    ]);

    const clinicaNome  = configs.clinica_nome || '';
    const profNome     = configs.prof_nome || '';
    const profCRP      = configs.prof_crp || '';
    const dataGeracao  = new Date().toLocaleDateString('pt-BR');

    const fmtMoney = v => 'R$ ' + Number(v||0).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
    const fmtData  = s => s ? s.split('-').reverse().join('/') : '—';

    const totalEntradas = pagamentos.reduce((s,p) => s + Number(p.valor||0), 0);
    const totalSaidas   = despesas.reduce((s,d) => s + Number(d.valor||0), 0);
    const saldo = totalEntradas - totalSaidas;

    // Agrupar despesas por categoria
    const catMap = {};
    despesas.forEach(d => {
      catMap[d.categoria] = (catMap[d.categoria]||0) + Number(d.valor||0);
    });

    const rowsPagamentos = pagamentos.length ? pagamentos.map(p => `
      <tr>
        <td>${fmtData(p.data_pagamento)}</td>
        <td>${p.pac_nome || p.paciente_nome || '—'}</td>
        <td>${p.descricao || '—'}</td>
        <td>${p.tipo || '—'}</td>
        <td class="val-pos">${fmtMoney(p.valor)}</td>
      </tr>`).join('') : '<tr><td colspan="5" class="empty-row">Nenhum pagamento no período</td></tr>';

    const rowsDespesas = despesas.length ? despesas.map(d => `
      <tr>
        <td>${fmtData(d.data_despesa)}</td>
        <td>${d.categoria || '—'}</td>
        <td>${d.descricao || '—'}</td>
        <td class="val-neg">${fmtMoney(d.valor)}</td>
      </tr>`).join('') : '<tr><td colspan="4" class="empty-row">Nenhuma despesa no período</td></tr>';

    const rowsCategorias = Object.entries(catMap).sort((a,b)=>b[1]-a[1]).map(([cat,val]) => `
      <tr><td>${cat}</td><td class="val-neg">${fmtMoney(val)}</td></tr>`).join('');

    const html = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><style>
      *{margin:0;padding:0;box-sizing:border-box}
      @page{size:A4;margin:1.2cm 1.6cm 2cm}
      body{font-family:'Segoe UI',Arial,sans-serif;background:#fff;color:#1f2937;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      table{width:100%;border-collapse:collapse;table-layout:fixed}
      thead td{padding:0}
      .header-inner{display:flex;flex-direction:column;align-items:center;text-align:center;gap:3px;padding:10px 0;border-bottom:2px solid #dbe4ec;background:#fff}
      .header-inner img{max-height:56px;max-width:160px;object-fit:contain}
      .h-nome{font-size:13pt;font-weight:800;color:#0f172a}
      .h-conf{font-size:7pt;color:#94a3b8;text-transform:uppercase;letter-spacing:.5px}
      .header-spacer{height:16px}
      tfoot td{padding:0}
      .footer-inner{border-top:1px solid #dbe4ec;display:flex;justify-content:space-between;padding:7px 0;font-size:7.5pt;color:#94a3b8}
      tbody td{padding:0;vertical-align:top}
      .doc{padding:0 0 28px}
      .rel-title{font-size:16pt;font-weight:800;color:#0f172a;text-align:center;margin:14px 0 2px}
      .rel-sub{font-size:9.5pt;color:#475569;text-align:center;margin-bottom:18px}
      .resumo-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:20px}
      .resumo-card{border-radius:12px;padding:14px 16px;border:1px solid #dbe4ec}
      .resumo-card.entrada{background:#f0fdf4;border-color:#bbf7d0}
      .resumo-card.saida{background:#fff1f2;border-color:#fecdd3}
      .resumo-card.saldo-pos{background:#eff6ff;border-color:#bfdbfe}
      .resumo-card.saldo-neg{background:#fff7ed;border-color:#fed7aa}
      .rc-label{font-size:8px;font-weight:800;text-transform:uppercase;letter-spacing:.8px;color:#64748b;margin-bottom:5px}
      .rc-valor{font-size:14pt;font-weight:800}
      .rc-valor.pos{color:#16a34a}.rc-valor.neg{color:#dc2626}.rc-valor.neu{color:#1d4ed8}
      .rc-count{font-size:8pt;color:#94a3b8;margin-top:3px}
      .secao{margin-top:18px}
      .secao h3{font-size:9.5pt;font-weight:800;color:#0f172a;text-transform:uppercase;letter-spacing:.8px;padding-bottom:6px;margin-bottom:10px;border-bottom:1px solid #dbe4ec;position:relative}
      .secao h3::before{content:'';position:absolute;left:0;bottom:-1px;width:50px;height:3px;border-radius:999px;background:linear-gradient(90deg,#1d4ed8,#7ab5a2)}
      .secao h3.neg::before{background:linear-gradient(90deg,#dc2626,#fb7185)}
      .data-table{width:100%;border-collapse:collapse;font-size:9pt}
      .data-table th{font-size:8px;font-weight:800;text-transform:uppercase;letter-spacing:.7px;color:#64748b;padding:6px 8px;border-bottom:2px solid #dbe4ec;text-align:left}
      .data-table td{padding:7px 8px;border-bottom:1px dashed #f1f5f9;color:#0f172a;vertical-align:top;word-break:break-word}
      .data-table tr:last-child td{border-bottom:none}
      .val-pos{color:#16a34a;font-weight:700;text-align:right}
      .val-neg{color:#dc2626;font-weight:700;text-align:right}
      .empty-row{text-align:center;color:#94a3b8;font-style:italic;padding:12px}
      .cat-table{width:50%}
      .saldo-final{margin-top:20px;padding:14px 18px;border-radius:12px;border:2px solid;display:flex;justify-content:space-between;align-items:center}
      .saldo-final.pos{background:#eff6ff;border-color:#93c5fd}
      .saldo-final.neg{background:#fff1f2;border-color:#fecaca}
      .sf-label{font-size:10pt;font-weight:800;color:#0f172a}
      .sf-valor{font-size:16pt;font-weight:800}
    </style></head><body>
    <table>
      <thead><tr><td>
        <div class="header-inner">
          ${logoBase64 ? `<img src="${logoBase64}" alt="Logo">` : ''}
          <div class="h-nome">${clinicaNome || 'Relatório Financeiro'}</div>
          <div class="h-conf">Relatório Financeiro — Documento Confidencial</div>
        </div>
        <div class="header-spacer"></div>
      </td></tr></thead>
      <tfoot><tr><td>
        <div class="footer-inner">
          <span>${clinicaNome ? clinicaNome + ' — ' : ''}Gerado em ${dataGeracao}</span>
          <span>Documento confidencial</span>
        </div>
      </td></tr></tfoot>
      <tbody><tr><td><div class="doc">

        <div class="rel-title">Relatório Financeiro — ${periodoLabel}</div>
        <div class="rel-sub">Período: ${dataInicioBr} a ${dataFimBr}${profNome ? ' • ' + profNome + (profCRP ? ' — CRP ' + profCRP : '') : ''}</div>

        <div class="resumo-grid">
          <div class="resumo-card entrada">
            <div class="rc-label">Total Recebido</div>
            <div class="rc-valor pos">${fmtMoney(totalEntradas)}</div>
            <div class="rc-count">${pagamentos.length} pagamento(s)</div>
          </div>
          <div class="resumo-card saida">
            <div class="rc-label">Total Despesas</div>
            <div class="rc-valor neg">${fmtMoney(totalSaidas)}</div>
            <div class="rc-count">${despesas.length} despesa(s)</div>
          </div>
          <div class="resumo-card ${saldo >= 0 ? 'saldo-pos' : 'saldo-neg'}">
            <div class="rc-label">Saldo do Período</div>
            <div class="rc-valor ${saldo >= 0 ? 'pos' : 'neg'}">${fmtMoney(saldo)}</div>
            <div class="rc-count">${saldo >= 0 ? 'Resultado positivo' : 'Resultado negativo'}</div>
          </div>
        </div>

        <div class="secao">
          <h3>Pagamentos Recebidos</h3>
          <table class="data-table">
            <thead><tr>
              <th style="width:14%">Data</th>
              <th style="width:26%">Paciente</th>
              <th style="width:32%">Descrição</th>
              <th style="width:14%">Tipo</th>
              <th style="width:14%;text-align:right">Valor</th>
            </tr></thead>
            <tbody>${rowsPagamentos}</tbody>
            <tfoot><tr>
              <td colspan="4" style="padding:8px;font-weight:800;font-size:9pt;color:#0f172a;border-top:2px solid #dbe4ec">Total Recebido</td>
              <td class="val-pos" style="border-top:2px solid #dbe4ec">${fmtMoney(totalEntradas)}</td>
            </tr></tfoot>
          </table>
        </div>

        <div class="secao">
          <h3 class="neg">Despesas</h3>
          <table class="data-table">
            <thead><tr>
              <th style="width:14%">Data</th>
              <th style="width:22%">Categoria</th>
              <th style="width:50%">Descrição</th>
              <th style="width:14%;text-align:right">Valor</th>
            </tr></thead>
            <tbody>${rowsDespesas}</tbody>
            <tfoot><tr>
              <td colspan="3" style="padding:8px;font-weight:800;font-size:9pt;color:#0f172a;border-top:2px solid #dbe4ec">Total Despesas</td>
              <td class="val-neg" style="border-top:2px solid #dbe4ec">${fmtMoney(totalSaidas)}</td>
            </tr></tfoot>
          </table>
        </div>

        ${Object.keys(catMap).length ? `
        <div class="secao">
          <h3 class="neg">Despesas por Categoria</h3>
          <table class="data-table cat-table">
            <thead><tr><th>Categoria</th><th style="text-align:right">Total</th></tr></thead>
            <tbody>${rowsCategorias}</tbody>
          </table>
        </div>` : ''}

        <div class="saldo-final ${saldo >= 0 ? 'pos' : 'neg'}">
          <span class="sf-label">Saldo Final do Período (${dataInicioBr} – ${dataFimBr})</span>
          <span class="sf-valor ${saldo >= 0 ? 'pos' : 'neg'}">${fmtMoney(saldo)}</span>
        </div>

      </div></td></tr></tbody>
    </table>
    </body></html>`;

    const nomeLimpo = periodoLabel.toLowerCase().replace(/ /g,'-');
    fecharModalRelatorioFinanceiro();
    const res = await ipcRenderer.invoke('exportar-pdf-encaminhamento', {
      htmlContent: html,
      suggestedName: `relatorio-financeiro-${nomeLimpo}-${dataFimBr.replace(/\//g,'-')}.pdf`
    });
    if (res?.canceled) return;
    if (!res?.success) { agdToast('e', '❌ Erro', 'Não foi possível salvar o PDF: ' + (res?.message||'')); return; }
    agdToast('s', '✅ PDF salvo', 'Relatório financeiro exportado com sucesso.');
  } catch(e) {
    fecharModalRelatorioFinanceiro();
    agdToast('e', '❌ Erro', e.message);
  }
  });
}

async function carregarFinanceiro() {
  try {
    const { filtro, ano, mes, competencia } = finObterFiltroAtual();
    const [pagamentos, despesas, recebimentos] = await Promise.all([
      ipcRenderer.invoke('listar-pagamentos', { ano, mes }),
      ipcRenderer.invoke('listar-despesas', { ano, mes }),
      ipcRenderer.invoke('listar-recebimentos-status', { competencia })
    ]);
    const totalEntradas = pagamentos.reduce((s, p) => s + Number(p.valor || 0), 0);
    const totalSaidas = despesas.reduce((s, d) => s + Number(d.valor || 0), 0);
    const resumo = {
      total_pagamentos: pagamentos.length,
      total_despesas: despesas.length,
      total_entradas: totalEntradas,
      total_saidas: totalSaidas,
      saldo: totalEntradas - totalSaidas
    };

    const recebimentosPendentes = recebimentos.filter(item => Number(item.pago) !== 1);
    const totalAReceber = recebimentosPendentes
      .reduce((acc, item) => acc + Number(item.valor_previsto || 0), 0);

    const totalRecebimentos = recebimentos.length;
    const recebimentosPagos = recebimentos.filter(item => Number(item.pago) === 1).length;
    const recebimentosAbertos = recebimentosPendentes.length;
    const taxaRecebimento = totalRecebimentos ? Math.round((recebimentosPagos / totalRecebimentos) * 100) : 0;
    const ticketMedio = Number(resumo.total_pagamentos || 0) > 0
      ? Number(resumo.total_entradas || 0) / Number(resumo.total_pagamentos || 1)
      : 0;

    const elValor = document.getElementById('fin-total-valor');
    const elReg = document.getElementById('fin-total-reg');
    const elRecibos = document.getElementById('fin-recibos-em');
    const elDespesas = document.getElementById('fin-total-despesas-valor');
    const elSaldo = document.getElementById('fin-saldo');
    const elAReceber = document.getElementById('fin-total-a-receber');

    if (elValor) elValor.textContent = finFormatMoney(resumo.total_entradas || 0);
    if (elReg) elReg.textContent = resumo.total_pagamentos || 0;
    if (elRecibos) elRecibos.textContent = pagamentos.filter(p => p.recibo_gerado).length;
    if (elDespesas) elDespesas.textContent = finFormatMoney(resumo.total_saidas || 0);
    if (elSaldo) elSaldo.textContent = finFormatMoney(resumo.saldo || 0);
    if (elAReceber) elAReceber.textContent = finFormatMoney(totalAReceber);

    const periodEl = document.getElementById('fin-period-label');
    if (periodEl) periodEl.textContent = filtro ? `Competência: ${filtro}` : 'Competência: todos os registros';
    const roleChip = document.getElementById('fin-role-chip');
    if (roleChip) roleChip.textContent = usuarioLogado?.role === 'admin' ? 'Perfil: Administrador geral' : 'Perfil: Usuário comum';

    const statusEl = document.getElementById('fin-status-pill');
    if (statusEl) {
      statusEl.className = 'fin-chip';
      if (Number(resumo.saldo || 0) > 0) {
        statusEl.classList.add('fin-chip-success');
        statusEl.textContent = 'Saldo positivo';
      } else if (Number(resumo.saldo || 0) < 0) {
        statusEl.classList.add('fin-chip-danger');
        statusEl.textContent = 'Saldo em atenção';
      } else {
        statusEl.classList.add('fin-chip-warn');
        statusEl.textContent = 'Saldo zerado';
      }
    }

    const ticketEl = document.getElementById('fin-ticket-medio');
    if (ticketEl) ticketEl.textContent = finFormatMoney(ticketMedio);
    const taxaEl = document.getElementById('fin-taxa-recebimento');
    if (taxaEl) taxaEl.textContent = `${taxaRecebimento}%`;
    const abertosEl = document.getElementById('fin-recebimentos-abertos');
    if (abertosEl) abertosEl.textContent = recebimentosAbertos;
    const pacientesEl = document.getElementById('fin-qtd-pacientes-fin');
    if (pacientesEl) pacientesEl.textContent = totalRecebimentos;
    const insightEl = document.getElementById('fin-insight-text');
    if (insightEl) {
      insightEl.textContent = recebimentosAbertos
        ? `${recebimentosAbertos} item(ns) ainda estão pendentes em A Receber nesta competência.`
        : 'Nenhum item pendente em A Receber nesta competência.';
    }

    const totalPagLabel = document.getElementById('fin-total-pag-label');
    if (totalPagLabel) totalPagLabel.textContent = `${pagamentos.length} lançamento(s)`;
    const totalRecLabel = document.getElementById('fin-total-rec-label');
    if (totalRecLabel) totalRecLabel.textContent = `${recebimentosAbertos} pendente(s)`;
    const totalDespLabel = document.getElementById('fin-total-desp-label');
    if (totalDespLabel) totalDespLabel.textContent = `${despesas.length} despesa(s)`;

    finRenderPagamentos(pagamentos);
    finRenderRecebimentos(recebimentosPendentes, competencia);
    finRenderDespesas(despesas);
    finRenderCharts({
      resumo,
      despesas,
      recebimentos,
      totalAReceber,
      totalRecebimentos,
      recebimentosPagos,
      recebimentosAbertos,
      taxaRecebimento
    });

    agdToast('s', '📊 Dashboard atualizado', filtro ? `Período: ${filtro}` : 'Todos os registros');
  } catch (err) {
    console.error('Erro ao carregar financeiro:', err);
  }
}

function finRenderCharts(data) {
  finRenderFluxoChart(data);
  finRenderRecebimentosChart(data);
  finRenderCategoriasChart(data?.despesas || []);
}

function finRenderFluxoChart(data) {
  const el = document.getElementById('fin-chart-fluxo');
  if (!el) return;
  const entrada = Number(data?.resumo?.total_entradas || 0);
  const saida = Number(data?.resumo?.total_saidas || 0);
  const saldo = Number(data?.resumo?.saldo || 0);
  const series = [
    { label: 'Recebido', value: entrada, cls: '', help: 'Entradas confirmadas no período', raw: entrada },
    { label: 'Despesas', value: saida, cls: 'expense', help: 'Saídas registradas no período', raw: saida },
    { label: 'Saldo', value: Math.abs(saldo), cls: saldo >= 0 ? 'balance-positive' : 'balance-negative', help: saldo >= 0 ? 'Resultado líquido positivo' : 'Resultado líquido em atenção', raw: saldo }
  ];
  const max = Math.max(...series.map(item => Math.abs(item.raw || 0)), 1);
  el.innerHTML = series.map(item => {
    const width = Math.max(item.raw === 0 ? 0 : 12, Math.round((Math.abs(item.value || 0) / max) * 100));
    return `
      <div class="fin-chart-bar-item">
        <div class="fin-chart-bar-head">
          <span><strong>${item.label}</strong></span>
          <strong>${finFormatMoney(item.raw || 0)}</strong>
        </div>
        <div class="fin-chart-bar-track"><div class="fin-chart-bar-fill ${item.cls}" style="width:${width}%"></div></div>
        <div class="fin-chart-caption"><span>${item.help}</span><span>${item.raw < 0 ? 'valor negativo' : 'valor do período'}</span></div>
      </div>`;
  }).join('');
}

function finRenderRecebimentosChart(data) {
  const ring = document.getElementById('fin-chart-ring');
  const valueEl = document.getElementById('fin-chart-ring-value');
  const legend = document.getElementById('fin-chart-recebimentos-legend');
  if (!ring || !valueEl || !legend) return;
  const pagos = Number(data?.recebimentosPagos || 0);
  const abertos = Number(data?.recebimentosAbertos || 0);
  const total = Number(data?.totalRecebimentos || 0);
  const taxa = Math.max(0, Math.min(100, Number(data?.taxaRecebimento || 0)));
  ring.style.setProperty('--pct', taxa);
  ring.style.setProperty('--accent', abertos > 0 ? '#f59e0b' : '#22c55e');
  valueEl.textContent = `${taxa}%`;
  legend.innerHTML = `
    <div class="fin-chart-legend-item">
      <div class="fin-chart-legend-label"><span class="fin-chart-dot paid"></span>Pagos</div>
      <strong>${pagos}</strong>
    </div>
    <div class="fin-chart-legend-item">
      <div class="fin-chart-legend-label"><span class="fin-chart-dot open"></span>Em aberto</div>
      <strong>${abertos}</strong>
    </div>
    <div class="fin-chart-legend-item">
      <div class="fin-chart-legend-label"><span class="fin-chart-dot total"></span>Total monitorado</div>
      <strong>${total}</strong>
    </div>
    <div class="fin-chart-legend-item">
      <div class="fin-chart-legend-label"><span class="fin-chart-dot open"></span>Valor em aberto</div>
      <strong>${finFormatMoney(data?.totalAReceber || 0)}</strong>
    </div>`;
}

function finRenderCategoriasChart(despesas) {
  const el = document.getElementById('fin-chart-categorias');
  if (!el) return;
  if (!Array.isArray(despesas) || !despesas.length) {
    el.innerHTML = '<div class="fin-chart-empty">Nenhuma despesa lançada neste período.</div>';
    return;
  }
  const grouped = despesas.reduce((acc, item) => {
    const key = (item.categoria || 'Sem categoria').trim() || 'Sem categoria';
    acc[key] = (acc[key] || 0) + Number(item.valor || 0);
    return acc;
  }, {});
  const series = Object.entries(grouped)
    .map(([label, value]) => ({ label, value }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 6);
  const max = Math.max(...series.map(item => item.value), 1);
  el.innerHTML = series.map(item => {
    const width = Math.max(12, Math.round((item.value / max) * 100));
    return `
      <div class="fin-chart-bar-item">
        <div class="fin-chart-bar-head">
          <span><strong>${esc(item.label)}</strong></span>
          <strong>${finFormatMoney(item.value)}</strong>
        </div>
        <div class="fin-chart-bar-track"><div class="fin-chart-bar-fill expense" style="width:${width}%"></div></div>
        <div class="fin-chart-caption"><span>Participação na composição de despesas</span><span>${Math.round((item.value / max) * 100)}% da maior categoria</span></div>
      </div>`;
  }).join('');
}

function abrirModalPagamento(pg = null) {
  document.getElementById('pag-id').value = '';
  document.getElementById('pag-paciente-nome').value = '';
  document.getElementById('pag-paciente-id').value = '';
  document.getElementById('pag-data').value = new Date().toISOString().slice(0,10);
  document.getElementById('pag-valor').value = '';
  document.getElementById('pag-tipo').value = 'sessao';
  document.getElementById('pag-descricao').value = '';
  document.getElementById('modal-pag-titulo').textContent = '➕ Registrar Pagamento';
  if (pg) {
    document.getElementById('pag-id').value = pg.id;
    document.getElementById('pag-paciente-nome').value = pg.pac_nome || pg.paciente_nome || '';
    document.getElementById('pag-paciente-id').value = pg.paciente_id || '';
    document.getElementById('pag-data').value = pg.data_pagamento;
    document.getElementById('pag-valor').value = pg.valor;
    document.getElementById('pag-tipo').value = pg.tipo || 'sessao';
    document.getElementById('pag-descricao').value = pg.descricao || '';
    document.getElementById('modal-pag-titulo').textContent = '✏️ Editar Pagamento';
  }
  document.getElementById('modal-pagamento').style.display = 'flex';
}

function fecharModalPagamento() {
  document.getElementById('modal-pagamento').style.display = 'none';
}

document.getElementById('modal-pagamento').addEventListener('click', e => {
  if (e.target === document.getElementById('modal-pagamento')) fecharModalPagamento();
});

async function salvarPagamento() {
  const id    = document.getElementById('pag-id').value;
  const data  = document.getElementById('pag-data').value;
  const valor = parseFloat(document.getElementById('pag-valor').value);
  if (!data || isNaN(valor) || valor <= 0) { alert('Informe data e valor válidos.'); return; }
  const pg = {
    paciente_id:   document.getElementById('pag-paciente-id').value || null,
    paciente_nome: document.getElementById('pag-paciente-nome').value,
    data_pagamento: data,
    valor,
    tipo:      document.getElementById('pag-tipo').value,
    descricao: document.getElementById('pag-descricao').value
  };
  if (id) { await ipcRenderer.invoke('atualizar-pagamento', id, pg); agdToast('s','✅ Pagamento atualizado',''); }
  else    { await ipcRenderer.invoke('criar-pagamento', pg); agdToast('s','✅ Pagamento registrado',''); }
  fecharModalPagamento();
  carregarFinanceiro();
}

let _pagEditCache = [];
async function editarPagamento(id) {
  // buscar dados atualizados recarregando
  const filtroEl = document.getElementById('fin-mes-filtro');
  const filtro = filtroEl ? filtroEl.value : '';
  let ano = null, mes = null;
  if (filtro && filtro.length === 7) [ano, mes] = filtro.split('-');
  const pags = await ipcRenderer.invoke('listar-pagamentos', { ano, mes });
  const pg = pags.find(p => p.id == id);
  if (pg) abrirModalPagamento(pg);
}

async function deletarPagamento(id) {
  if (!confirm('Excluir este pagamento?')) return;
  await ipcRenderer.invoke('deletar-pagamento', id);
  agdToast('s','✅ Pagamento removido','');
  carregarFinanceiro();
}

function abrirModalDespesa(desp = null) {
  document.getElementById('desp-id').value = '';
  document.getElementById('desp-data').value = new Date().toISOString().slice(0,10);
  document.getElementById('desp-valor').value = '';
  document.getElementById('desp-descricao').value = '';
  document.getElementById('desp-categoria-outros').value = '';
  document.querySelectorAll('input[name="desp-categoria"]').forEach(el => el.checked = false);
  document.getElementById('modal-desp-titulo').textContent = '➖ Registrar Despesa';

  if (desp) {
    document.getElementById('desp-id').value = desp.id;
    document.getElementById('desp-data').value = desp.data_despesa || '';
    document.getElementById('desp-valor').value = desp.valor || '';
    document.getElementById('desp-descricao').value = desp.descricao || '';
    const radios = Array.from(document.querySelectorAll('input[name="desp-categoria"]'));
    const match = radios.find(r => r.value === (desp.categoria || ''));
    if (match) match.checked = true;
    else {
      const outros = document.querySelector('input[name="desp-categoria"][value="Outros"]');
      if (outros) outros.checked = true;
      document.getElementById('desp-categoria-outros').value = desp.categoria || '';
    }
    document.getElementById('modal-desp-titulo').textContent = '✏️ Editar Despesa';
  }

  finSyncDespesaOutro();
  document.getElementById('modal-despesa').style.display = 'flex';
}

function fecharModalDespesa() {
  document.getElementById('modal-despesa').style.display = 'none';
}

document.getElementById('modal-despesa').addEventListener('click', e => {
  if (e.target === document.getElementById('modal-despesa')) fecharModalDespesa();
});

async function salvarDespesa() {
  const id = document.getElementById('desp-id').value;
  const data = document.getElementById('desp-data').value;
  const valor = parseFloat(document.getElementById('desp-valor').value);
  const categoria = finCategoriaDespesaSelecionada();
  const descricao = document.getElementById('desp-descricao').value.trim();

  if (!data || isNaN(valor) || valor <= 0) {
    alert('Informe data e valor válidos para a despesa.');
    return;
  }
  if (!categoria) {
    alert('Selecione uma categoria para a despesa.');
    return;
  }

  const payload = { data_despesa: data, categoria, descricao, valor };
  if (id) {
    await ipcRenderer.invoke('atualizar-despesa', id, payload);
    agdToast('s','✅ Despesa atualizada','');
  } else {
    await ipcRenderer.invoke('criar-despesa', payload);
    agdToast('s','✅ Despesa registrada','');
  }
  fecharModalDespesa();
  carregarFinanceiro();
}

async function editarDespesa(id) {
  const { ano, mes } = finObterFiltroAtual();
  const despesas = await ipcRenderer.invoke('listar-despesas', { ano, mes });
  const desp = despesas.find(item => item.id == id);
  if (desp) abrirModalDespesa(desp);
}

async function deletarDespesa(id) {
  if (!confirm('Excluir esta despesa?')) return;
  await ipcRenderer.invoke('deletar-despesa', id);
  agdToast('s','✅ Despesa removida','');
  carregarFinanceiro();
}

async function salvarDescricaoRecebimento(recebimentoId, btn) {
  const input = document.getElementById(`fin-rec-desc-${recebimentoId}`);
  const descricao = input ? input.value.trim() : '';
  if (btn) btn.dataset.textoCarregando = 'Salvando...';
  const res = await comBotaoCarregando(btn, () =>
    ipcRenderer.invoke('salvar-descricao-recebimento', { recebimentoId, descricao })
  );
  if (!res.success) {
    agdToast('d', 'Erro', res.message || 'Não foi possível salvar a descrição.');
    return;
  }
  agdToast('s','✅ Descrição salva','Controle atualizado.');
}

async function alternarRecebimentoPago(recebimentoId, pago, btn) {
  const input = document.getElementById(`fin-rec-desc-${recebimentoId}`);
  const descricao = input ? input.value.trim() : '';
  if (btn) btn.dataset.textoCarregando = 'Processando...';
  const res = await comBotaoCarregando(btn, () =>
    ipcRenderer.invoke('atualizar-recebimento-status', { recebimentoId, descricao, pago })
  );
  if (!res.success) {
    agdToast('d', 'Erro', res.message || 'Não foi possível atualizar o recebimento.');
    return;
  }
  agdToast('s', '✅ Marcado como pago', 'O item foi movido para Pagamentos Recebidos.');
  carregarFinanceiro();
}


// ══════════════════════════════════════════════════════════
//  RECIBOS — EMISSÃO EM LOTE
// ══════════════════════════════════════════════════════════

async function carregarPacientesRecibo() {
  try {
    const pacientes = await obterPacientesComCache();
    renderListaPacientesRecibo(pacientes);
    // Pre-carregar configs do profissional
    const configs = await ipcRenderer.invoke('obter-todas-configs');
    if (configs.prof_nome) { const el = document.getElementById('recibo-prof-nome'); if (el && !el.value) el.value = configs.prof_nome; }
    if (configs.prof_crp)  { const el = document.getElementById('recibo-prof-crp');  if (el && !el.value) el.value = configs.prof_crp;  }
    if (configs.prof_local){ const el = document.getElementById('recibo-cidade');     if (el && !el.value) el.value = configs.prof_local; }
  } catch(e) {}
}

function renderListaPacientesRecibo(pacientes) {
  const container = document.getElementById('recibo-pac-lista');
  if (!container) return;
  if (!pacientes || !pacientes.length) {
    container.innerHTML = `<div class="empty-state" style="padding:12px"><p>Nenhum paciente cadastrado.</p></div>`;
    return;
  }
  container.innerHTML = pacientes.map(p => `
    <div class="recibo-pac-item" onclick="selecionarPacienteRecibo('${p.id}', '${p.nome_completo.replace(/'/g,"\\'")}', '${p.cpf || ''}')">
      <div class="pav" style="width:36px;height:36px;font-size:13px;flex-shrink:0;">${p.nome_completo.split(' ').slice(0,2).map(w=>w[0]).join('').toUpperCase()}</div>
      <div>
        <div style="font-weight:700;font-size:13px">${p.nome_completo}</div>
        <div style="font-size:11px;color:var(--text2)">🪪 ${formatarCPF(p.cpf)} ${p.valor_sessao ? ' · 💰 R$ '+Number(p.valor_sessao).toFixed(2).replace('.',',') : ''}</div>
      </div>
    </div>`).join('');
}

function filtrarPacientesRecibo() {
  const busca = document.getElementById('recibo-pac-busca').value.toLowerCase();
  document.querySelectorAll('#recibo-pac-lista .recibo-pac-item').forEach(item => {
    item.style.display = item.textContent.toLowerCase().includes(busca) ? '' : 'none';
  });
}

async function selecionarPacienteRecibo(id, nome, cpf) {
  document.getElementById('recibo-pac-id').value   = id;
  document.getElementById('recibo-pac-nome').value = nome;
  document.getElementById('recibo-pac-cpf').value  = formatarCPF(cpf);

  // Tentar preencher valor da sessão do paciente
  try {
    const p = await ipcRenderer.invoke('buscar-paciente', id);
    if (p && p.valor_sessao) {
      const elVal = document.getElementById('recibo-valor');
      if (elVal && !elVal.value) elVal.value = p.valor_sessao;
    }
  } catch(e) {}

  // Destacar paciente selecionado
  document.querySelectorAll('#recibo-pac-lista .recibo-pac-item').forEach(i => i.classList.remove('recibo-pac-selected'));
  // Mostrar formulário
  document.getElementById('recibo-form-card').style.display = '';

  // Número automático
  const elNum = document.getElementById('recibo-numero');
  if (elNum && !elNum.value) {
    const agora = new Date();
    elNum.value = `${String(Math.floor(Math.random()*900)+100)}/${agora.getFullYear()}`;
  }
  // Data padrão hoje
  const elData = document.getElementById('recibo-data');
  if (elData && !elData.value) elData.value = new Date().toISOString().slice(0,10);
}

function limparFormRecibo() {
  ['recibo-pac-id','recibo-pac-nome','recibo-pac-cpf','recibo-valor','recibo-numero',
   'recibo-data','recibo-descricao','recibo-datas-sessoes'].forEach(id => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  document.getElementById('recibo-form-card').style.display = 'none';
}

async function gerarRecibo() {
  const pacId   = document.getElementById('recibo-pac-id').value;
  const pacNome = document.getElementById('recibo-pac-nome').value;
  const pacCpf  = document.getElementById('recibo-pac-cpf').value;
  const valor   = parseFloat(document.getElementById('recibo-valor').value);
  const numero  = document.getElementById('recibo-numero').value;
  const data    = document.getElementById('recibo-data').value;
  const especia = document.getElementById('recibo-especialidade').value;
  const descric = document.getElementById('recibo-descricao').value;
  const datas   = document.getElementById('recibo-datas-sessoes').value;
  const cidade  = document.getElementById('recibo-cidade').value;
  const profNome= document.getElementById('recibo-prof-nome').value;
  const profCrp = document.getElementById('recibo-prof-crp').value;

  if (!pacNome) { alert('Selecione um paciente.'); return; }
  if (isNaN(valor) || valor <= 0) { alert('Informe o valor do recibo.'); return; }
  if (!data) { alert('Informe a data do recibo.'); return; }
  if (!profNome || !profCrp) { alert('Informe o nome e CRP do profissional.'); return; }

  const btn = document.getElementById('btn-gerar-recibo');
  if (btn) btn.dataset.textoCarregando = 'Gerando recibo...';
  await comBotaoCarregando(btn, async () => {
  // Buscar logo e configs
  const dadosRec = await ipcRenderer.invoke('obter-dados-recibo', pacId || 0);
  const logoBase64 = dadosRec.success ? dadosRec.logoBase64 : null;
  const configs    = dadosRec.success ? dadosRec.configs    : {};

  const html = gerarHTMLRecibo({
    pacNome, pacCpf, valor, numero, data, especia, descric, datas, cidade, profNome, profCrp,
    logoBase64, configs
  });

  const res = await ipcRenderer.invoke('abrir-janela-html', { htmlContent: html, titulo: `Recibo – ${pacNome}` });
  if (!res.success) { alert('Erro ao gerar recibo: ' + res.message); return; }

  // Registrar no financeiro
  if (pacId) {
    await ipcRenderer.invoke('criar-pagamento', {
      paciente_id: pacId,
      paciente_nome: pacNome,
      data_pagamento: data,
      valor,
      descricao: descric || `Recibo nº ${numero}`,
      tipo: 'sessao'
    });
  }
  });
}

// Número por extenso (PT-BR)
function valorPorExtenso(valor) {
  if (!valor || isNaN(valor)) return '';
  const inteiro = Math.floor(valor);
  const centavos = Math.round((valor - inteiro) * 100);

  const unidades = ['','um','dois','três','quatro','cinco','seis','sete','oito','nove','dez','onze','doze','treze','quatorze','quinze','dezesseis','dezessete','dezoito','dezenove'];
  const dezenas  = ['','','vinte','trinta','quarenta','cinquenta','sessenta','setenta','oitenta','noventa'];
  const centenas = ['','cem','duzentos','trezentos','quatrocentos','quinhentos','seiscentos','setecentos','oitocentos','novecentos'];

  function converterGrupo(n) {
    if (n === 0) return '';
    if (n < 20) return unidades[n];
    if (n < 100) {
      const d = Math.floor(n/10), u = n%10;
      return dezenas[d] + (u > 0 ? ' e ' + unidades[u] : '');
    }
    if (n === 100) return 'cem';
    const c = Math.floor(n/100), resto = n%100;
    return centenas[c] + (resto > 0 ? ' e ' + converterGrupo(resto) : '');
  }

  let resultado = '';
  if (inteiro === 0) {
    resultado = 'zero reais';
  } else if (inteiro === 1) {
    resultado = 'um real';
  } else if (inteiro < 1000) {
    resultado = converterGrupo(inteiro) + ' reais';
  } else if (inteiro < 1000000) {
    const mil = Math.floor(inteiro/1000), resto = inteiro%1000;
    resultado = (mil === 1 ? 'mil' : converterGrupo(mil) + ' mil')
      + (resto > 0 ? ' e ' + converterGrupo(resto) : '') + ' reais';
  } else {
    resultado = inteiro.toLocaleString('pt-BR') + ' reais';
  }

  if (centavos > 0) {
    resultado += ' e ' + converterGrupo(centavos) + (centavos === 1 ? ' centavo' : ' centavos');
  }
  return resultado.charAt(0).toUpperCase() + resultado.slice(1);
}

function gerarHTMLRecibo({ pacNome, pacCpf, valor, numero, data, especia, descric, datas, cidade, profNome, profCrp, logoBase64, configs }) {
  const clinicaNome  = configs.clinica_nome   || '';
  const clinicaEnd   = configs.clinica_endereco || '';
  const clinicaTel   = configs.clinica_telefone || '';
  const clinicaEmail = configs.clinica_email   || '';
  const valorFmt = `R$ ${Number(valor).toFixed(2).replace('.',',')}`;
  const valorExt = valorPorExtenso(Number(valor));
  const dataFmt  = formatarDataPDF(data);
  const dataHoje = new Date().toLocaleDateString('pt-BR');
  const cidadeData = cidade ? `${cidade}, ${dataFmt}` : dataFmt;
  const endRodape = [clinicaEnd, clinicaTel, clinicaEmail].filter(Boolean).join(' • ');

  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<title>Recibo – ${pacNome}</title><style>
*{margin:0;padding:0;box-sizing:border-box;}
body{font-family:'Segoe UI',Arial,sans-serif;color:#111;font-size:11pt;background:#fff;padding:20px;}
.btn-imp{display:block;margin:0 auto 20px;padding:10px 28px;background:#2563eb;color:#fff;border:none;border-radius:8px;font-size:12pt;cursor:pointer;}
.recibo-box{max-width:720px;margin:0 auto;border:2px solid #2563eb;border-radius:12px;padding:32px 36px;}
.header{text-align:center;border-bottom:2px solid #bfdbfe;padding-bottom:16px;margin-bottom:20px;}
.header img{max-width:140px;max-height:70px;display:block;margin:0 auto 8px;}
.clinica-nome{font-size:15pt;font-weight:700;color:#1e293b;}
.clinica-info{font-size:9pt;color:#555;margin-top:3px;}
.recibo-titulo{font-size:18pt;font-weight:800;color:#2563eb;text-align:center;margin:20px 0 6px;letter-spacing:2px;text-transform:uppercase;}
.recibo-num{text-align:center;font-size:10pt;color:#64748b;margin-bottom:22px;}
.rec-body{background:#f0f7ff;border-radius:10px;padding:20px 24px;margin-bottom:20px;line-height:1.9;font-size:11pt;}
.rec-body strong{font-weight:700;}
.datas-sessoes{background:#fff;border:1px solid #bfdbfe;border-radius:8px;padding:12px 16px;margin-top:14px;font-size:10pt;color:#374151;}
.assinatura-area{display:flex;justify-content:flex-end;margin-top:36px;}
.assinatura-bloco{text-align:center;}
.assinatura-linha{border-bottom:1.5px solid #374151;width:220px;margin:0 auto 6px;}
.assinatura-nome{font-size:10pt;font-weight:700;}
.assinatura-crp{font-size:9pt;color:#555;}
.assinatura-esp{font-size:9pt;color:#2563eb;}
.cidade-data{text-align:center;margin:18px 0 10px;font-size:10pt;color:#555;}
.rodape{margin-top:22px;padding-top:12px;border-top:1px solid #e2e8f0;text-align:center;font-size:8.5pt;color:#888;}
@media print{body{padding:0;} .btn-imp{display:none!important;} @page{margin:1.5cm 1.8cm;}}
</style></head><body>
<button class="btn-imp no-print" onclick="window.print()">🖨️ Imprimir / Salvar PDF</button>
<div class="recibo-box">
  <div class="header">
    ${logoBase64 ? `<img src="${logoBase64}" alt="Logo">` : ''}
    ${clinicaNome ? `<div class="clinica-nome">${clinicaNome}</div>` : ''}
    ${[clinicaEnd, clinicaTel, clinicaEmail].filter(Boolean).length ? `<div class="clinica-info">${[clinicaEnd, clinicaTel, clinicaEmail].filter(Boolean).join(' • ')}</div>` : ''}
  </div>

  <div class="recibo-titulo">RECIBO</div>
  ${numero ? `<div class="recibo-num">Nº ${numero}</div>` : ''}

  <div class="rec-body">
    <p>Recebi de <strong>${pacNome}</strong>${pacCpf ? `, CPF <strong>${pacCpf}</strong>,` : ','} a importância de <strong>${valorFmt}</strong> (<em>${valorExt}</em>), referente a:</p>
    <p style="margin-top:10px;">${descric || 'Atendimento psicológico.'}</p>
    ${datas ? `<div class="datas-sessoes">📅 <strong>Datas das sessões:</strong> ${datas}</div>` : ''}
  </div>

  <div class="cidade-data">${cidadeData}</div>

  <div class="assinatura-area">
    <div class="assinatura-bloco">
      <div class="assinatura-linha"></div>
      <div class="assinatura-nome">${profNome}</div>
      ${profCrp ? `<div class="assinatura-crp">CRP ${profCrp}</div>` : ''}
      ${especia ? `<div class="assinatura-esp">${especia}</div>` : ''}
    </div>
  </div>

  ${endRodape ? `<div class="rodape">${endRodape}</div>` : ''}
</div>
</body></html>`;
}


// ══════════════════════════════════════════════════════════
//  ENCAMINHAMENTO PSIQUIÁTRICO
// ══════════════════════════════════════════════════════════
function encDraftKey(patientId) {
  return `encaminhamentoDraft:${patientId || 'geral'}`;
}

const ENC_FINALIDADE_PADRAO = 'O presente documento tem como finalidade o encaminhamento do(a) paciente acima identificado(a) para avaliação especializada, visando complementação diagnóstica e/ou consideração de conduta terapêutica complementar, conforme avaliação clínica psicológica.';
const ENC_ETICA_PADRAO = 'Este documento foi elaborado conforme as diretrizes do Código de Ética Profissional do Psicólogo (CFP), respeitando o sigilo profissional, a autonomia do(a) paciente e limitando-se às informações estritamente necessárias para o objetivo do encaminhamento.';

function marcarSintomaEncaminhamento() {
  const outrosChk = document.getElementById('enc-sintoma-outros');
  const outrosTxt = document.getElementById('enc-sintoma-outros-texto');
  if (!outrosChk || !outrosTxt) return;
  outrosTxt.style.display = outrosChk.checked ? '' : 'none';
}

function coletarDadosEncaminhamento() {
  const sintomasMarcados = Array.from(document.querySelectorAll('.enc-sintoma:checked')).map(el => el.value);
  const outrosMarcado = document.getElementById('enc-sintoma-outros')?.checked;
  const outrosTexto = document.getElementById('enc-sintoma-outros-texto')?.value.trim() || '';
  if (outrosMarcado && outrosTexto) sintomasMarcados.push(`Outros: ${outrosTexto}`);

  return {
    pacienteId: pacienteAtual?.id || '',
    pacienteNome: v('enc-paciente-nome'),
    pacienteNascimento: v('enc-paciente-nascimento'),
    pacienteDocumento: v('enc-paciente-documento'),
    psicologoNome: v('enc-psicologo-nome'),
    psicologoCrp: v('enc-psicologo-crp'),
    psicologoContato: v('enc-psicologo-contato'),
    finalidadeDocumento: v('enc-finalidade-documento'),
    acompanhamentoDesde: v('enc-acompanhamento-desde'),
    frequencia: v('enc-frequencia'),
    demandas: v('enc-demandas'),
    observacoesClinicas: v('enc-observacoes-clinicas'),
    sintomasMarcados,
    justificativa: v('enc-justificativa'),
    usoMedicacao: v('enc-uso-medicacao'),
    historicoPsiquiatrico: v('enc-historico-psiquiatrico'),
    outrasObservacoes: v('enc-outras-observacoes'),
    consentimentoNome: v('enc-consentimento-nome'),
    consentimentoAssinatura: v('enc-consentimento-assinatura'),
    consentimentoData: v('enc-consentimento-data'),
    declaracaoEtica: v('enc-declaracao-etica'),
    cidade: v('enc-cidade'),
    dataDocumento: v('enc-data-documento'),
    assinaturaPsicologo: v('enc-assinatura-psicologo')
  };
}

function salvarRascunhoEncaminhamento(silencioso = false) {
  if (!pacienteAtual) return;
  localStorage.setItem(encDraftKey(pacienteAtual.id), JSON.stringify(coletarDadosEncaminhamento()));
  if (!silencioso) agdToast('s', '💾 Rascunho salvo', 'Dados do encaminhamento armazenados neste navegador.');
}

async function abrirModalEncaminhamento() {
  if (!pacienteAtual) {
    alert('Abra o prontuário de um paciente para gerar o encaminhamento.');
    return;
  }
  const configs = await ipcRenderer.invoke('obter-todas-configs');
  let draft = {};
  try { draft = JSON.parse(localStorage.getItem(encDraftKey(pacienteAtual.id)) || '{}'); } catch (_) {}

  document.getElementById('enc-paciente-nome').value = draft.pacienteNome || pacienteAtual.nome_completo || '';
  document.getElementById('enc-paciente-nascimento').value = draft.pacienteNascimento || pacienteAtual.data_nascimento || '';
  document.getElementById('enc-paciente-documento').value = draft.pacienteDocumento || formatarCPF(pacienteAtual.cpf || '');
  document.getElementById('enc-psicologo-nome').value = draft.psicologoNome || configs.prof_nome || '';
  document.getElementById('enc-psicologo-crp').value = draft.psicologoCrp || configs.prof_crp || '';
  document.getElementById('enc-psicologo-contato').value = draft.psicologoContato || [configs.clinica_telefone, configs.clinica_email].filter(Boolean).join(' • ');
  document.getElementById('enc-finalidade-documento').value = draft.finalidadeDocumento || ENC_FINALIDADE_PADRAO;
  document.getElementById('enc-acompanhamento-desde').value = draft.acompanhamentoDesde || '';
  document.getElementById('enc-frequencia').value = draft.frequencia || '';
  document.getElementById('enc-demandas').value = draft.demandas || '';
  document.getElementById('enc-observacoes-clinicas').value = draft.observacoesClinicas || '';
  document.getElementById('enc-justificativa').value = draft.justificativa || '';
  document.getElementById('enc-uso-medicacao').value = draft.usoMedicacao || '';
  document.getElementById('enc-historico-psiquiatrico').value = draft.historicoPsiquiatrico || '';
  document.getElementById('enc-outras-observacoes').value = draft.outrasObservacoes || '';
  document.getElementById('enc-consentimento-nome').value = draft.consentimentoNome || pacienteAtual.nome_completo || '';
  document.getElementById('enc-consentimento-assinatura').value = draft.consentimentoAssinatura || '';
  document.getElementById('enc-consentimento-data').value = draft.consentimentoData || new Date().toISOString().slice(0, 10);
  document.getElementById('enc-declaracao-etica').value = draft.declaracaoEtica || ENC_ETICA_PADRAO;
  document.getElementById('enc-cidade').value = draft.cidade || configs.prof_local || '';
  document.getElementById('enc-data-documento').value = draft.dataDocumento || new Date().toISOString().slice(0, 10);
  document.getElementById('enc-assinatura-psicologo').value = draft.assinaturaPsicologo || configs.prof_nome || '';

  document.querySelectorAll('.enc-sintoma').forEach(el => {
    el.checked = (draft.sintomasMarcados || []).some(vl => vl === el.value);
  });
  const outrosMarcado = (draft.sintomasMarcados || []).find(vl => String(vl).startsWith('Outros:'));
  document.getElementById('enc-sintoma-outros').checked = !!outrosMarcado;
  document.getElementById('enc-sintoma-outros-texto').value = outrosMarcado ? String(outrosMarcado).replace(/^Outros:\s*/, '') : '';
  marcarSintomaEncaminhamento();

  document.getElementById('modal-encaminhamento').style.display = 'flex';
}

function fecharModalEncaminhamento() {
  const modal = document.getElementById('modal-encaminhamento');
  if (modal) modal.style.display = 'none';
}

function linhaCheck(label, ativo) {
  return `${ativo ? '☑' : '☐'} ${label}`;
}

function gerarHTMLEncaminhamentoPsiquiatrico(data, logoBase64) {
  const sintomas = [
    'Ansiedade',
    'Humor deprimido',
    'Alterações de sono',
    'Alterações de apetite',
    'Dificuldades cognitivas',
    'Oscilações de humor'
  ];
  const checked = item => data.sintomasMarcados.includes(item) ? 'checked' : '';
  const outros = data.sintomasMarcados.find(vl => String(vl).startsWith('Outros:'));
  const finalidade = data.finalidadeDocumento || ENC_FINALIDADE_PADRAO;
  const etica = data.declaracaoEtica || ENC_ETICA_PADRAO;

  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
  <title>Encaminhamento para Avaliação – ${esc(data.pacienteNome)}</title>
  <style>
    *{box-sizing:border-box;}
    body{font-family:'Segoe UI',Arial,sans-serif;background:#fff;color:#111;padding:22px;line-height:1.45;font-size:11pt;}
    .topbar{display:flex;justify-content:center;gap:10px;flex-wrap:wrap;margin:0 auto 16px;max-width:860px;}
    .btn-print,.btn-clean{display:inline-flex;align-items:center;justify-content:center;padding:10px 24px;border:none;border-radius:8px;font-size:12pt;cursor:pointer;}
    .btn-print{background:#2563eb;color:#fff;}
    .btn-clean{background:#e2e8f0;color:#0f172a;}
    .helper{max-width:860px;margin:0 auto 16px;padding:10px 12px;border:1px solid #dbe4ea;border-radius:10px;background:#f8fafc;font-size:10pt;color:#475569;}
    .doc{max-width:860px;margin:0 auto;border:1px solid #dbe4ea;border-radius:14px;padding:30px 34px;}
    .head{text-align:center;border-bottom:2px solid #dbeafe;padding-bottom:14px;margin-bottom:18px;}
    .head img{max-width:150px;max-height:72px;display:block;margin:0 auto 10px;}
    h1{font-size:16pt;color:#1d4ed8;margin:0;text-transform:uppercase;}
    .sub{font-size:9.5pt;color:#64748b;margin-top:6px;}
    .sec{margin:16px 0 18px;break-inside:avoid;}
    .sec h2{font-size:11pt;color:#1e3a8a;border-bottom:1px solid #cbd5e1;padding-bottom:5px;margin-bottom:10px;text-transform:uppercase;}
    .field{margin:6px 0;}
    .label{font-weight:700;color:#334155;display:block;margin-bottom:4px;}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;}
    .check-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px 14px;}
    .check-item{padding:8px 10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;display:flex;align-items:center;gap:8px;}
    .line-input,.line-area{width:100%;border:1px solid #cbd5e1;border-radius:8px;padding:9px 10px;font:inherit;background:#fff;color:#111;}
    .line-area{min-height:76px;resize:vertical;white-space:pre-wrap;}
    .line-area.long{min-height:118px;}
    .fixed-note{font-size:9.5pt;color:#64748b;margin-top:6px;}
    .sign{margin-top:18px;padding-top:12px;border-top:1px solid #e2e8f0;}
    .sign-line{border-bottom:1px solid #334155;height:28px;margin-bottom:6px;}
    .mini{font-size:9.5pt;color:#64748b;}
    @media print{body{padding:0} .topbar,.helper{display:none!important;} @page{margin:1.4cm 1.5cm;}}
  </style>
</head><body>
  <div class="topbar">
    <button class="btn-print" id="btn-salvar-pdf">💾 Salvar como PDF</button>
    <button class="btn-clean" onclick="window.scrollTo({top:0,behavior:'smooth'})">⬆️ Voltar ao topo</button>
  </div>
  <div class="helper">Os campos abaixo permanecem editáveis. Revise, ajuste se necessário e clique em <strong>Salvar como PDF</strong> para escolher onde salvar.</div>
  <div class="doc" id="doc-enc">
    <div class="head">
      ${logoBase64 ? `<img src="${logoBase64}" alt="Logo">` : ''}
      <h1>Encaminhamento para Avaliação</h1>
      <div class="sub">Formulário editável gerado pelo sistema clínico.</div>
    </div>

    <div class="sec"><h2>1. Identificação do(a) Paciente</h2>
      <div class="grid">
        <div class="field"><span class="label">Nome</span><input class="line-input" id="enc-pac-nome" value="${esc(data.pacienteNome)}"></div>
        <div class="field"><span class="label">Data de nascimento</span><input class="line-input" value="${formatarDataPDF(data.pacienteNascimento)}"></div>
      </div>
      <div class="field"><span class="label">Documento (opcional)</span><input class="line-input" value="${esc(data.pacienteDocumento)}"></div>
    </div>

    <div class="sec"><h2>2. Identificação do(a) Psicólogo(a)</h2>
      <div class="field"><span class="label">Nome</span><input class="line-input" value="${esc(data.psicologoNome)}"></div>
      <div class="grid">
        <div class="field"><span class="label">CRP</span><input class="line-input" value="${esc(data.psicologoCrp)}"></div>
        <div class="field"><span class="label">Contato profissional</span><input class="line-input" value="${esc(data.psicologoContato)}"></div>
      </div>
    </div>

    <div class="sec"><h2>3. Finalidade do Documento</h2>
      <textarea class="line-area">${esc(finalidade)}</textarea>
    </div>

    <div class="sec"><h2>4. Contexto do Acompanhamento Psicológico</h2>
      <div class="grid">
        <div class="field"><span class="label">Acompanhamento desde</span><input class="line-input" value="${formatarDataPDF(data.acompanhamentoDesde)}"></div>
        <div class="field"><span class="label">Frequência</span><input class="line-input" value="${esc(data.frequencia)}"></div>
      </div>
      <div class="field"><span class="label">Principais demandas apresentadas</span><textarea class="line-area long">${esc(data.demandas)}</textarea></div>
    </div>

    <div class="sec"><h2>5. Observações Clínicas Relevantes</h2>
      <div class="mini">Descrever de forma objetiva, técnica e sem exposição desnecessária, respeitando o sigilo e a dignidade do paciente.</div>
      <div class="field" style="margin-top:10px;"><textarea class="line-area long">${esc(data.observacoesClinicas)}</textarea></div>
      <div class="field" style="margin-top:10px;"><span class="label">Sintomas observados (quando pertinente)</span></div>
      <div class="check-grid">
        ${sintomas.map(item => `<label class="check-item"><input type="checkbox" ${checked(item)}> <span>${item}</span></label>`).join('')}
        <label class="check-item"><input type="checkbox" ${outros ? 'checked' : ''}> <span>Outros</span></label>
      </div>
      <div class="field" style="margin-top:10px;"><input class="line-input" value="${esc(outros ? String(outros).replace(/^Outros:\s*/, '') : '')}" placeholder="Descreva outros sintomas, se houver"></div>
    </div>

    <div class="sec"><h2>6. Justificativa do Encaminhamento</h2>
      <div class="field">O encaminhamento se faz necessário considerando:</div>
      <textarea class="line-area long">${esc(data.justificativa)}</textarea>
      <div class="fixed-note">Pode incluir suspeita clínica, necessidade de avaliação medicamentosa, intensidade dos sintomas, impacto funcional etc.</div>
    </div>

    <div class="sec"><h2>7. Informações Adicionais (Opcional e com Consentimento)</h2>
      <div class="field"><span class="label">Uso atual de medicação</span><input class="line-input" value="${esc(data.usoMedicacao)}"></div>
      <div class="field"><span class="label">Histórico psiquiátrico (se informado)</span><input class="line-input" value="${esc(data.historicoPsiquiatrico)}"></div>
      <div class="field"><span class="label">Outras observações relevantes</span><textarea class="line-area">${esc(data.outrasObservacoes)}</textarea></div>
    </div>

    <div class="sec"><h2>8. Consentimento do(a) Paciente</h2>
      <textarea class="line-area">Declaro que estou ciente e de acordo com o presente encaminhamento, autorizando o compartilhamento das informações aqui contidas exclusivamente para fins de avaliação psiquiátrica.</textarea>
      <div class="grid" style="margin-top:10px;">
        <div class="field"><span class="label">Nome do(a) paciente</span><input class="line-input" value="${esc(data.consentimentoNome)}"></div>
        <div class="field"><span class="label">Data</span><input class="line-input" value="${formatarDataPDF(data.consentimentoData)}"></div>
      </div>
      <div class="field" style="margin-top:12px;"><span class="label">Assinatura / identificação</span><div class="sign-line"></div><div>${esc(data.consentimentoAssinatura)}</div></div>
    </div>

    <div class="sec"><h2>9. Declaração Ética</h2>
      <textarea class="line-area">${esc(etica)}</textarea>
    </div>

    <div class="sec"><h2>10. Local e Data</h2>
      <div class="grid">
        <div class="field"><span class="label">Cidade</span><input class="line-input" value="${esc(data.cidade)}"></div>
        <div class="field"><span class="label">Data</span><input class="line-input" value="${formatarDataPDF(data.dataDocumento)}"></div>
      </div>
    </div>

    <div class="sec sign"><h2>11. Assinatura do(a) Psicólogo(a)</h2>
      <div style="display:flex;flex-direction:column;align-items:center;text-align:center;margin-top:10px;">
        <div class="sign-line"></div>
        <div><strong>${esc(data.psicologoNome) || 'Nome completo'}</strong></div>
        <div>CRP: ${esc(data.psicologoCrp) || '____________________'}</div>
        <div class="mini" style="margin-top:8px;">Identificação / assinatura digitada:</div>
        <input class="line-input" style="text-align:center;max-width:320px;" value="${esc(data.assinaturaPsicologo || data.psicologoNome || '')}">
      </div>
    </div>
  </div>

  <script>
  (function() {
    var ponte = (typeof require !== 'undefined')
      ? require('electron').ipcRenderer
      : (window.opener && window.opener.webApi);
    document.getElementById('btn-salvar-pdf').addEventListener('click', function() {
      try {
        // Captura todos os valores atuais dos campos editáveis
        var allInputs = document.querySelectorAll('.doc input.line-input');
        var allAreas  = document.querySelectorAll('.doc textarea.line-area');
        var allChecks = document.querySelectorAll('.doc input[type=checkbox]');

        // Clona o doc e converte TODOS os campos em elementos estáticos.
        // Isso garante que o PDF mostra o texto completo, sem cortes de scroll.
        var tmpDiv = document.createElement('div');
        tmpDiv.innerHTML = document.getElementById('doc-enc').outerHTML;

        // Substituir <input> por <div class="pdf-val">
        var pInputs = tmpDiv.querySelectorAll('input.line-input');
        allInputs.forEach(function(el, i) {
          if (!pInputs[i]) return;
          var div = document.createElement('div');
          div.className = 'pdf-val';
          div.textContent = el.value || '';
          pInputs[i].parentNode.replaceChild(div, pInputs[i]);
        });

        // Substituir <textarea> por <div class="pdf-area">
        var pAreas = tmpDiv.querySelectorAll('textarea.line-area');
        allAreas.forEach(function(el, i) {
          if (!pAreas[i]) return;
          var div = document.createElement('div');
          div.className = pAreas[i].className.indexOf('long') >= 0 ? 'pdf-area long' : 'pdf-area';
          div.textContent = el.value || '';
          pAreas[i].parentNode.replaceChild(div, pAreas[i]);
        });

        // Marcar checkboxes
        var pChecks = tmpDiv.querySelectorAll('input[type=checkbox]');
        allChecks.forEach(function(el, i) {
          if (!pChecks[i]) return;
          var label = pChecks[i].closest('.check-item');
          if (label) label.style.background = el.checked ? '#eff6ff' : '#f8fafc';
          if (label) label.style.borderColor = el.checked ? '#93c5fd' : '#e2e8f0';
          if (el.checked) {
            var mark = document.createElement('span');
            mark.textContent = '✓ ';
            mark.style.color = '#1d4ed8';
            mark.style.fontWeight = '700';
            pChecks[i].parentNode.replaceChild(mark, pChecks[i]);
          } else {
            var mark = document.createElement('span');
            mark.textContent = '☐ ';
            mark.style.color = '#94a3b8';
            pChecks[i].parentNode.replaceChild(mark, pChecks[i]);
          }
        });

        var nome = (document.getElementById('enc-pac-nome') || {value:'paciente'}).value || 'paciente';
        var nomeLimpo = nome.trim().replace(/[\/\\:*?"<>|]+/g, '-');

        // CSS de impressão: campos estáticos expandem naturalmente
        var printCSS = [
          '*{box-sizing:border-box;}',
          'body{font-family:Segoe UI,Arial,sans-serif;background:#fff;color:#111;padding:22px;line-height:1.45;font-size:11pt;}',
          '.doc{max-width:860px;margin:0 auto;border:1px solid #dbe4ea;border-radius:14px;padding:30px 34px;}',
          '.head{text-align:center;border-bottom:2px solid #dbeafe;padding-bottom:14px;margin-bottom:18px;}',
          '.head img{max-width:150px;max-height:72px;display:block;margin:0 auto 10px;}',
          'h1{font-size:16pt;color:#1d4ed8;margin:0;text-transform:uppercase;}',
          '.sub{font-size:9.5pt;color:#64748b;margin-top:6px;}',
          '.sec{margin:16px 0 18px;break-inside:avoid;}',
          '.sec h2{font-size:11pt;color:#1e3a8a;border-bottom:1px solid #cbd5e1;padding-bottom:5px;margin-bottom:10px;text-transform:uppercase;}',
          '.field{margin:6px 0;}',
          '.label{font-weight:700;color:#334155;display:block;margin-bottom:4px;}',
          '.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;}',
          '.check-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px 14px;}',
          '.check-item{padding:8px 10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;display:flex;align-items:center;gap:8px;}',
          /* Campos convertidos para estáticos — sem altura fixa, texto completo */
          '.pdf-val{width:100%;border:1px solid #cbd5e1;border-radius:8px;padding:9px 10px;background:#fff;color:#111;min-height:36px;word-break:break-word;}',
          '.pdf-area{width:100%;border:1px solid #cbd5e1;border-radius:8px;padding:9px 10px;background:#fff;color:#111;white-space:pre-wrap;word-break:break-word;min-height:76px;}',
          '.pdf-area.long{min-height:118px;}',
          '.fixed-note{font-size:9.5pt;color:#64748b;margin-top:6px;}',
          '.sign{margin-top:18px;padding-top:12px;border-top:1px solid #e2e8f0;}',
          '.sign-line{border-bottom:1px solid #334155;width:260px;margin:0 auto 6px;}',
          '.sign [style]{text-align:center !important;}',
          '.pdf-val[style]{text-align:center;max-width:320px;margin:0 auto;}',
          '.sec.sign .field,.sec.sign .label,.sec.sign .pdf-val,.sec.sign .pdf-area{text-align:center;}',
          '.sec.sign > div > *{display:block;margin-left:auto;margin-right:auto;}',
          '.mini{font-size:9.5pt;color:#64748b;}',
          '@page{margin:1.4cm 1.5cm;size:A4;}'
        ].join(' ');

        var htmlFinal = '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><style>' + printCSS + '</style></head><body>' + tmpDiv.innerHTML + '</body></html>';

        if (!ponte) { alert('Não foi possível conectar ao sistema principal. Feche esta janela e tente novamente pelo app.'); return; }
        ponte.invoke('exportar-pdf-encaminhamento', {
          htmlContent: htmlFinal,
          suggestedName: 'encaminhamento-' + nomeLimpo + '.pdf'
        }).then(function(res) {
          if (res && res.canceled) return;
          if (!res || !res.success) { alert('Erro ao salvar PDF: ' + ((res && res.message) || 'Falha.')); return; }
          alert('PDF salvo com sucesso!');
        }).catch(function(err) { alert('Erro: ' + err.message); });
      } catch(err) {
        alert('Erro ao preparar PDF: ' + err.message);
      }
    });
  })();
  </script>
</body></html>`;
}

async function gerarEncaminhamentoPsiquiatrico() {
  const data = coletarDadosEncaminhamento();
  if (!data.pacienteNome) return alert('Informe o nome do paciente.');
  if (!data.psicologoNome || !data.psicologoCrp) return alert('Informe o nome e CRP do(a) psicólogo(a).');
  salvarRascunhoEncaminhamento(true);
  const logoBase64 = await ipcRenderer.invoke('obter-logo');
  const html = gerarHTMLEncaminhamentoPsiquiatrico(data, logoBase64);
  const res = await ipcRenderer.invoke('abrir-janela-html', { htmlContent: html, titulo: `Encaminhamento – ${data.pacienteNome}` });
  if (!res.success) {
    alert('Erro ao gerar o encaminhamento: ' + res.message);
    return;
  }
  agdToast('s', '🩺 Encaminhamento pronto', 'Revise e salve em PDF na janela aberta.');
}



// ══════════════════════════════════════════════════════════
//  AGENDA CLÍNICA — MÓDULO COMPLETO
// ══════════════════════════════════════════════════════════

function agdInitIfNeeded() {
  if (agdRuntimeTimer) { clearInterval(agdRuntimeTimer); agdRuntimeTimer = null; }
  agdSyncReminderCache();
  if (agdInit) {
    agdRenderAll();
    agdRenderStats();
    agdCheckBdays();
    agdCheckConfirms();
    agdCheckUpcomingReminders();
  } else {
    agdInit = true;
    agdRenderAll(); agdRenderStats(); agdCheckBdays(); agdCheckConfirms(); agdCheckUpcomingReminders();
    // Toast Dashboard atualizado
    setTimeout(() => agdToast('s', '📊 Dashboard atualizado', 'Agenda carregada com sucesso!'), 300);
  }
  agdRuntimeTimer = setInterval(() => { agdRenderTodayList(); agdCheckConfirms(); agdCheckUpcomingReminders(); }, 60000);
}

// ── AGENDA NAVIGATION ─────────────────────────────────────
function agdOpenAptModal(editId=null) {
  agdClearAptModal();
  if (editId) {
    const a = agdApts.find(x=>x.id==editId); if(!a) return;
    document.getElementById('aptEid').value = a.id;
    document.getElementById('aptMTitle').textContent = '✏️ Editar Consulta';
    document.getElementById('aptDate').value = a.date;
    document.getElementById('aptTime').value = a.time;
    document.getElementById('aptObs').value = a.obs || '';
    agdRefreshProfessionalSelector(String(a.professionalId || ''));
    const pat = agdPacs.find(p=>String(p.id)==String(a.patId));
    if (pat) agdSelPatient(pat); else document.getElementById('aptPSearch').value = a.patName||'';
  } else {
    document.getElementById('aptMTitle').textContent = '📋 Nova Consulta';
    document.getElementById('aptDate').value = agdFmtDate(new Date());
    agdRefreshProfessionalSelector(isReceptionUser() ? '' : String(usuarioLogado?.cloudId || ''));
  }
  document.getElementById('aptModal').classList.add('open');
}
function closeAptModal() { document.getElementById('aptModal').classList.remove('open'); }
function agdClearAptModal() {
  ['aptEid','aptPId','aptDate','aptTime','aptObs','aptProfessional'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  document.getElementById('aptPSearch').value = ''; agdSelPat = null;
  document.getElementById('newPFields').classList.add('hidden');
  document.getElementById('pSelDisp').classList.add('hidden');
  document.getElementById('aptPSearch').classList.remove('hidden');
  document.getElementById('pDropdown').classList.remove('open');
  agdRefreshProfessionalSelector(isReceptionUser() ? '' : String(usuarioLogado?.cloudId || ''));
}
function openAptModal(editId) { agdOpenAptModal(editId); }

function agdOpenPatModal(editId=null) {
  ['patEid','pmName','pmWa','pmCpf','pmObs'].forEach(id => document.getElementById(id).value = '');
  document.getElementById('pmBirth').value = '';
  if (editId) {
    const p = agdPacs.find(x=>x.id==editId); if(!p) return;
    document.getElementById('patEid').value = p.id;
    document.getElementById('patMTitle').textContent = '✏️ Editar Paciente';
    document.getElementById('pmName').value  = p.name  || '';
    document.getElementById('pmBirth').value = p.birth || '';
    document.getElementById('pmWa').value    = p.wa    || '';
    document.getElementById('pmCpf').value   = formatarCPF(p.cpf) || '';
    document.getElementById('pmObs').value   = p.obs   || '';
  } else { document.getElementById('patMTitle').textContent = '👤 Novo Paciente'; }
  document.getElementById('patModal').classList.add('open');
}
function closePatModal() { document.getElementById('patModal').classList.remove('open'); }
function openRescModal(id) {
  const a = agdApts.find(x=>x.id==id); if(!a) return;
  const p = agdGetPat(a);
  document.getElementById('rescId').value   = id;
  document.getElementById('rescDate').value = '';
  document.getElementById('rescTime').value = '';
  document.getElementById('rescObs').value  = '';
  document.getElementById('rescPatInfo').innerHTML = `<strong>${esc(p.name)}</strong><br><span style="color:var(--text2)">Atual: ${a.date.split('-').reverse().join('/')} às ${a.time}</span>`;
  document.getElementById('rescModal').classList.add('open');
}
function closeRescModal() { document.getElementById('rescModal').classList.remove('open'); }

// ── PATIENT SEARCH ────────────────────────────────────────
function filterPSearch() {
  const q = document.getElementById('aptPSearch').value.toLowerCase().trim();
  const dd = document.getElementById('pDropdown');
  if (!q) { dd.classList.remove('open'); return; }
  const matches = agdPacs.filter(p => String(p.name || '').toLowerCase().includes(q)).sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR'));
  dd.innerHTML = '';
  matches.forEach(p => {
    const d = document.createElement('div'); d.className = 'popt';
    d.innerHTML = `<div class="popt-n">${esc(p.name)}</div><div class="popt-i">📱 ${p.wa||'—'}${p.birth?' · 🎂 '+agdFmtBirth(p.birth):''}${p.cpf?' · 🪪 '+formatarCPF(p.cpf):''}</div>`;
    d.onclick = () => agdSelPatient(p); dd.appendChild(d);
  });
  {
    const add = document.createElement('div'); add.className = 'popt';
    add.innerHTML = `<div class="popt-n" style="color:var(--primary)">➕ Cadastrar "${esc(document.getElementById('aptPSearch').value)}" como novo paciente (ficha completa)</div>`;
    add.onclick = () => agdIrParaCadastroCompleto(document.getElementById('aptPSearch').value);
    dd.appendChild(add);
  }
  dd.classList.add('open');
}
let agdRetomarAgendamentoContexto = null;

function agdIrParaCadastroCompleto(nomeDigitado) {
  agdRetomarAgendamentoContexto = {
    date: document.getElementById('aptDate').value,
    time: document.getElementById('aptTime').value,
    obs: document.getElementById('aptObs').value,
    professionalId: isReceptionUser() ? (document.getElementById('aptProfessional')?.value || '') : ''
  };
  closeAptModal();
  limparFormPaciente();
  if (nomeDigitado) document.getElementById('nome_completo').value = nomeDigitado;
  navegarPara('novo-paciente', document.getElementById('menu-novo'));
  agdToast('s', '📋 Complete a ficha do paciente', 'Depois de salvar, você volta direto pra terminar o agendamento.');
}

function agdSelPatient(p) {
  agdSelPat = p; document.getElementById('aptPId').value = p.id;
  document.getElementById('aptPSearch').classList.add('hidden');
  document.getElementById('pDropdown').classList.remove('open');
  document.getElementById('newPFields').classList.add('hidden');
  const disp = document.getElementById('pSelDisp');
  disp.classList.remove('hidden'); disp.style.display = 'flex';
  document.getElementById('pSelName').textContent = p.name;
  document.getElementById('pSelMeta').textContent = `📱 ${p.wa||'—'}${p.birth?' · 🎂 '+agdFmtBirth(p.birth):''}${p.cpf?' · 🪪 '+formatarCPF(p.cpf):''}`;
}
function clearPSel() {
  agdSelPat = null; document.getElementById('aptPId').value = '';
  document.getElementById('aptPSearch').value = '';
  document.getElementById('aptPSearch').classList.remove('hidden');
  document.getElementById('pSelDisp').classList.add('hidden');
  document.getElementById('newPFields').classList.add('hidden');
}
function showNewPat(name='') {
  if (isReceptionUser()) {
    agdToast('d', 'Acesso restrito', 'O perfil Recepção pode apenas selecionar pacientes já cadastrados.');
    return;
  }
  document.getElementById('pDropdown').classList.remove('open');
  document.getElementById('newPFields').classList.remove('hidden');
  document.getElementById('aptPSearch').classList.add('hidden');
  document.getElementById('npName').value = name || document.getElementById('aptPSearch').value;
}
function agdShowNewPat(name) { showNewPat(name); }

// ── APPOINTMENTS ──────────────────────────────────────────
function agdHasConflict(date, time, excludeId = null, professionalId = null) {
  const targetProfessionalId = String(professionalId || usuarioLogado?.cloudId || '');
  return agdApts.some(a => a.id != excludeId
    && a.date === date
    && a.time === time
    && a.status !== 'cancelled'
    && String(a.professionalId || targetProfessionalId) === targetProfessionalId);
}

async function saveApt() {
  const editId = document.getElementById('aptEid').value;
  const date   = document.getElementById('aptDate').value;
  const time   = document.getElementById('aptTime').value;
  const obs    = document.getElementById('aptObs').value;
  const profField = document.getElementById('aptProfessional');
  const professionalId = String(isReceptionUser() ? (profField?.value || '') : (usuarioLogado?.cloudId || ''));
  if (!date || !time) { agdToast('d','Erro','Informe data e horário.'); return; }
  if (!professionalId) { agdToast('d','Erro','Selecione o profissional.'); return; }
  let patId='', patName='', patWa='';
  if (!document.getElementById('newPFields').classList.contains('hidden')) {
    const n = document.getElementById('npName').value.trim();
    const w = document.getElementById('npWa').value.replace(/\D/g,'');
    const b = document.getElementById('npBirth').value;
    const cpf = document.getElementById('npCpf').value.replace(/\D/g,'');
    const o = document.getElementById('npObs').value;
    if (!n) { agdToast('d','Erro','Informe o nome do paciente.'); return; }
    const np = {id:String(Date.now()),name:n,wa:w,birth:b,cpf,obs:o,created:Date.now()};
    agdPacs.push(np); saveAgdPacs();
    patId=np.id; patName=n; patWa=w;
    agdToast('s','Paciente cadastrado',`${n} adicionado.`);
  } else if (agdSelPat) {
    patId=agdSelPat.id; patName=agdSelPat.name; patWa=agdSelPat.wa;
  } else if (document.getElementById('aptPId').value) {
    const pidReforco = document.getElementById('aptPId').value;
    const pacReforco = agdPacs.find(p => String(p.id) === String(pidReforco));
    if (pacReforco) { patId=pacReforco.id; patName=pacReforco.name; patWa=pacReforco.wa; }
    else { patId=pidReforco; patName=document.getElementById('pSelName')?.textContent || ''; }
  } else { agdToast('d','Erro','Selecione ou cadastre um paciente.'); return; }
  if (agdHasConflict(date, time, editId || null, professionalId)) {
    agdToast('d','Horário indisponível','Já existe uma consulta agendada para este dia e horário.');
    return;
  }
  const profissionalSelecionado = agdProfessionals.find(item => String(item.id) === professionalId) || { id: professionalId, nome: usuarioLogado?.nome || 'Profissional' };
  const data = {
    id:editId||String(Date.now()),
    patId,
    patName,
    patWa,
    date,
    time,
    obs,
    status:'pending',
    professionalId,
    professionalName: profissionalSelecionado.nome || 'Profissional',
    created:editId?undefined:Date.now()
  };
  if (editId) {
    const i = agdApts.findIndex(a=>a.id==editId);
    if (i!==-1) { data.created=agdApts[i].created; agdApts[i]=data; }
    agdToast('s','Atualizado','Consulta atualizada.');
  } else { agdApts.push(data); agdToast('s','Agendado!','Consulta criada.'); }
  agdSyncReminderCache();
  saveAgdApts();
  closeAptModal(); agdRenderAll(); agdRenderStats(); agdCheckUpcomingReminders();
  await agdPersistNow();
}

async function delApt(id) {
  if (!confirm('Excluir este agendamento?')) return;
  agdApts = agdApts.filter(a=>a.id!=id); agdSyncReminderCache(); saveAgdApts();
  agdRenderAll(); agdRenderStats(); agdToast('s','Excluído','Agendamento removido.');
  await agdPersistNow();
}

async function saveResc() {
  const id   = document.getElementById('rescId').value;
  const date = document.getElementById('rescDate').value;
  const time = document.getElementById('rescTime').value;
  const obs  = document.getElementById('rescObs').value;
  if (!date || !time) { agdToast('d','Erro','Informe nova data e horário.'); return; }
  if (agdHasConflict(date, time, id || null)) {
    agdToast('d','Horário indisponível','Já existe uma consulta agendada para este dia e horário.');
    return;
  }
  const i = agdApts.findIndex(a=>a.id==id);
  if (i!==-1) {
    agdApts[i].date=date; agdApts[i].time=time;
    if (obs) agdApts[i].obs = (agdApts[i].obs?agdApts[i].obs+' | ':'')+obs;
    agdSyncReminderCache();
    saveAgdApts();
    closeRescModal();
    agdRenderAll(); agdRenderStats(); agdCheckUpcomingReminders(); agdToast('s','Reagendado!','Consulta reagendada.');
    await agdPersistNow();
  } else {
    closeRescModal();
  }
}

// ── PATIENTS (Agenda) ─────────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function savePat() {
  const n = document.getElementById('pmName').value.trim();
  if (!n) { agdToast('d','Erro','Nome é obrigatório.'); return; }
  const eid = document.getElementById('patEid').value;
  const cpfRaw = document.getElementById('pmCpf').value.replace(/\D/g,'');
  if (!validarCPF(cpfRaw)) { agdToast('d','Erro','CPF inválido — confira os números digitados.'); return; }
  const birth = document.getElementById('pmBirth').value;
  const wa = document.getElementById('pmWa').value.replace(/\D/g,'');
  const obs = document.getElementById('pmObs').value;

  const jaEhPacienteReal = eid && UUID_RE.test(eid);

  try {
    let novoId = eid;
    if (jaEhPacienteReal) {
      await ipcRenderer.invoke('atualizar-paciente', eid, {
        nome_completo: n, cpf: cpfRaw, telefone: wa, data_nascimento: birth, contato_emergencia: obs
      });
    } else {
      const criado = await ipcRenderer.invoke('criar-paciente', {
        nome_completo: n, cpf: cpfRaw, telefone: wa, data_nascimento: birth, contato_emergencia: obs
      });
      if (!criado?.success) { agdToast('d','Erro', criado?.message || 'Não foi possível criar o paciente.'); return; }
      novoId = criado.id;
    }

    const pd = { id: novoId, name: n, birth, wa, cpf: cpfRaw, obs, created: eid ? undefined : Date.now() };
    invalidarCachePacientes();

    if (eid) {
      const i = agdPacs.findIndex(p=>p.id==eid);
      if (i!==-1) { pd.created=agdPacs[i].created; agdPacs[i]=pd; }
      agdApts = agdApts.map(a => a.patId == eid ? { ...a, patId: novoId, patName: pd.name, patWa: pd.wa } : a);
      agdToast('s','Atualizado','Dados do paciente atualizados.');
    } else {
      agdPacs.push(pd);
      agdToast('s','Cadastrado',`${n} cadastrado — já disponível no Prontuário.`);
    }
    saveAgdPacs(); saveAgdApts(); closePatModal(); agdRenderAll(); agdRenderStats();
    if (eid) showPacDetail(pd.id);
  } catch (err) {
    agdToast('d','Erro', err.message || 'Não foi possível salvar o paciente.');
  }
}

function renderPacList() {
  const q = (document.getElementById('pacSearch')?.value||'').toLowerCase();
  const list = [...agdPacs].filter(p=>!q||p.name.toLowerCase().includes(q)).sort((a,b)=>a.name.localeCompare(b.name));
  const el = document.getElementById('pacList'); if (!el) return;
  if (!list.length) { el.innerHTML = emptyHTML('👤','Nenhum paciente encontrado.'); return; }
  el.innerHTML = '';
  list.forEach(p => {
    const c = document.createElement('div'); c.className='pc';
    const initials = p.name.split(' ').slice(0,2).map(w=>w[0]).join('').toUpperCase();
    const isBday = agdCheckIsBday(p);
    const cnt = agdApts.filter(a=>a.patId==p.id).length;
    const pid = agdJsId(p.id);
    c.innerHTML = `<div class="pav ${isBday?'bday-av':''}">${isBday?'🎂':initials}</div>
      <div style="flex:1;min-width:0"><div class="pc-name">${esc(p.name)}${isBday?' 🎉':''}</div><div class="pc-meta">📱 ${p.wa||'—'}${p.cpf?' · 🪪 '+formatarCPF(p.cpf):''} · ${cnt} consulta(s)</div></div>
      <div style="display:flex;gap:5px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end">
        <button class="btn btn-p btn-sm" onclick="agdQuickApt('${pid}');event.stopPropagation()">+ Consulta</button>
        <button class="btn btn-w btn-sm" onclick="agdOpenPatModal('${pid}');event.stopPropagation()">✏️</button>
        <button class="btn btn-d btn-sm" onclick="delPac('${pid}');event.stopPropagation()">🗑️</button>
        <button class="btn btn-g btn-sm" onclick="showPacDetail('${pid}');event.stopPropagation()">Ver</button>
      </div>`;
    c.onclick = () => showPacDetail(p.id); el.appendChild(c);
  });
}

function agdQuickApt(patId) {
  if (isReceptionUser()) {
    agdToast('d', 'Acesso restrito', 'Use a agenda geral para criar novos agendamentos.');
    return;
  }
  const p = agdPacs.find(x=>String(x.id)==String(patId)); if (!p) return;
  agdClearAptModal();
  document.getElementById('aptMTitle').textContent = '📋 Nova Consulta';
  document.getElementById('aptDate').value = agdFmtDate(new Date());
  document.getElementById('aptModal').classList.add('open');
  setTimeout(() => agdSelPatient(p), 80);
}

function showPacDetail(id) {
  if (isReceptionUser()) {
    agdToast('d', 'Acesso restrito', 'O perfil Recepção não pode abrir prontuários ou detalhes clínicos.');
    return;
  }
  const p = agdPacs.find(x=>String(x.id)==String(id)); if (!p) return;
  const panel = document.getElementById('pacDetail');
  const patApts = agdApts.filter(a=>a.patId==id).sort((a,b)=>b.date.localeCompare(a.date)||b.time.localeCompare(a.time));
  const isBday = agdCheckIsBday(p);
  const initials = p.name.split(' ').slice(0,2).map(w=>w[0]).join('').toUpperCase();
  const bdayMsg = agdBuildBdayMsg(p);
  const bdayLink = `https://api.whatsapp.com/send?phone=55${p.wa}&text=${encodeURIComponent(bdayMsg)}`;
  const pid = agdJsId(p.id);
  const aptHtml = patApts.length===0 ? '<p style="color:var(--muted);font-size:13px">Nenhuma consulta registrada.</p>' :
    patApts.map(a => {
      const done = agdAptDone(a);
      const msg = agdBuildWaMsg(p.name,a.date,a.time);
      const wl = `https://api.whatsapp.com/send?phone=55${p.wa}&text=${encodeURIComponent(msg)}`;
      const aid = agdJsId(a.id);
      return `<div class="apt ${done?'done':''}" style="margin-bottom:7px">
        <div class="apt-time" style="font-size:14px">${a.time}</div><div class="apt-bar"></div>
        <div class="apt-info"><div style="font-size:11px;color:var(--text2)">${a.date.split('-').reverse().join('/')}</div><div style="font-size:12px">${esc(a.obs)||'Sem obs.'}</div></div>
        <div style="display:flex;gap:4px">
          ${!done&&p.wa?`<a href="${wl}" target="_blank" class="btn btn-wa btn-sm" style="text-decoration:none">📲</a>`:''}
          <button class="btn btn-w btn-sm" onclick="openAptModal('${aid}')">✏️</button>
          <button class="btn btn-g btn-sm" onclick="openRescModal('${aid}')">🔄</button>
        </div>
      </div>`;
    }).join('');
  panel.innerHTML = `<div class="card">
    <div style="display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:14px">
      <div style="display:flex;align-items:center;gap:11px">
        <div class="pav" style="width:48px;height:48px;font-size:18px">${isBday?'🎂':initials}</div>
        <div><div style="font-size:17px;font-weight:800">${esc(p.name)}${isBday?' 🎉':''}</div>
        <div style="font-size:12px;color:var(--text2);margin-top:3px">${p.birth?'🎂 '+agdFmtBirth(p.birth):'Nascimento não informado'}</div></div>
      </div>
      <div style="display:flex;gap:5px">
        <button class="btn btn-w btn-sm" onclick="agdOpenPatModal('${pid}')">✏️</button>
        <button class="btn btn-d btn-sm" onclick="delPac('${pid}')">🗑️</button>
      </div>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-bottom:13px">
      <div style="background:var(--bg);border-radius:8px;padding:10px"><div style="font-size:10px;font-weight:800;text-transform:uppercase;color:var(--text2)">WhatsApp</div><div style="font-weight:700;margin-top:3px">${p.wa||'—'}</div></div>
      <div style="background:var(--bg);border-radius:8px;padding:10px"><div style="font-size:10px;font-weight:800;text-transform:uppercase;color:var(--text2)">CPF</div><div style="font-weight:700;margin-top:3px;font-size:12px;word-break:break-all">${formatarCPF(p.cpf)||'—'}</div></div>
    </div>
    ${p.obs?`<div style="background:var(--bg);border-radius:8px;padding:10px;margin-bottom:13px"><div style="font-size:10px;font-weight:800;text-transform:uppercase;color:var(--text2);margin-bottom:5px">Observações</div><div style="font-size:13px">${esc(p.obs)}</div></div>`:''}
    <div style="display:flex;gap:7px;margin-bottom:14px;flex-wrap:wrap">
      ${p.wa?`<a href="https://api.whatsapp.com/send?phone=55${p.wa}" target="_blank" class="btn btn-wa btn-sm" style="text-decoration:none">💬 WhatsApp</a>`:''}
      ${isBday&&p.wa?`<a href="${bdayLink}" target="_blank" class="btn btn-bday btn-sm" style="text-decoration:none">🎉 Parabéns</a>`:''}
      <button class="btn btn-p btn-sm" onclick="agdQuickApt('${pid}')">+ Consulta</button>
    </div>
    <div style="border-top:2px solid var(--border);padding-top:13px">
      <div style="font-weight:800;margin-bottom:11px">📋 Histórico (${patApts.length})</div>
      ${aptHtml}
    </div>
  </div>`;
}

async function delPac(id) {
  const p = agdPacs.find(x=>x.id==id);
  const hasApts = agdApts.some(a=>a.patId==id);
  let msg = `Excluir "${p?.name}"?`;
  if (hasApts) msg += '\n\n⚠️ As consultas deste paciente também serão removidas.';
  if (!confirm(msg)) return;
  agdPacs = agdPacs.filter(x=>x.id!=id);
  agdApts = agdApts.filter(a=>a.patId!=id);
  agdSyncReminderCache();
  saveAgdPacs(); saveAgdApts(); agdRenderAll(); agdRenderStats();
  document.getElementById('pacDetail').innerHTML = '<div class="card"><div class="empty"><div class="empty-ic">👆</div><p>Selecione um paciente.</p></div></div>';
  agdToast('s','Excluído','Paciente removido.');
}

// ── RENDER ────────────────────────────────────────────────
function agdRenderAll() { agdRenderTodayList(); agdRenderAgdDay(); renderMonthCalendar(); renderFullAgenda(); renderPacList(); agdUpdateTodayLbl(); }
function agdUpdateTodayLbl() {
  const opts = {weekday:'long',day:'2-digit',month:'long',year:'numeric'};
  const el = document.getElementById('todayLbl'); if (el) el.textContent = new Date().toLocaleDateString('pt-BR',opts);
}
function agdRenderStats() {
  const td = agdTodayStr(); const wd = agdWeekDates(); const visible = agdGetVisibleApts();
  const el1=document.getElementById('sHoje'); if(el1) el1.textContent=visible.filter(a=>a.date===td&&a.status!=='cancelled').length;
  const el2=document.getElementById('sSem');  if(el2) el2.textContent=visible.filter(a=>wd.includes(a.date)&&a.status!=='cancelled').length;
  const el3=document.getElementById('sPacs'); if(el3) el3.textContent=agdPacs.length;
}
function agdWeekDates() {
  const r=[]; const now=new Date(); const day=now.getDay();
  const mon=new Date(now); mon.setDate(now.getDate()-(day===0?6:day-1));
  for(let i=0;i<7;i++){const d=new Date(mon);d.setDate(mon.getDate()+i);r.push(agdFmtDate(d));}
  return r;
}

// ── TODAY ─────────────────────────────────────────────────
let agdHojeModo = 'hoje';
function agdSetHojeModo(modo) {
  agdHojeModo = modo;
  agdRenderTodayList();
}
// Mostra, na tela Hoje, a lista do botão escolhido (Consultas Hoje, Esta Semana ou Pacientes).
function agdRenderTodayList() {
  const mapa = { hoje: 'statBtnHoje', semana: 'statBtnSemana', pacientes: 'statBtnPacs' };
  Object.keys(mapa).forEach(m => { const b = document.getElementById(mapa[m]); if (b) b.classList.toggle('active', m === agdHojeModo); });
  const titulo = document.getElementById('hojeTitulo');
  if (titulo) titulo.textContent = agdHojeModo === 'semana' ? '📆 Esta Semana' : agdHojeModo === 'pacientes' ? '👥 Pacientes (Agenda)' : '📋 Hoje';
  if (agdHojeModo === 'semana') return agdRenderHojeSemana();
  if (agdHojeModo === 'pacientes') return agdRenderHojePacientes();
  return agdRenderHojeDia();
}
function agdRenderHojeSemana() {
  const el = document.getElementById('todayList'); if (!el) return;
  const wd = agdWeekDates(); const td = agdTodayStr();
  const list = agdGetVisibleApts().filter(a => wd.includes(a.date) && a.status !== 'cancelled').sort(agdSortApt);
  if (!list.length) { el.innerHTML = emptyHTML('📭', 'Nenhuma consulta nesta semana.'); return; }
  el.innerHTML = '';
  wd.forEach(data => {
    const doDia = list.filter(a => a.date === data);
    if (!doDia.length) return;
    const h = document.createElement('div'); h.className = 'hoje-dia-titulo';
    const rotulo = new Date(data + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });
    h.textContent = rotulo + (data === td ? ' (hoje)' : '') + ' — ' + doDia.length + ' consulta(s)';
    el.appendChild(h);
    el.appendChild(agdAptListEl(doDia));
  });
}
function agdRenderHojePacientes() {
  const el = document.getElementById('todayList'); if (!el) return;
  const list = [...agdPacs].sort((a, b) => a.name.localeCompare(b.name));
  if (!list.length) { el.innerHTML = emptyHTML('👤', 'Nenhum paciente cadastrado na agenda.'); return; }
  el.innerHTML = '';
  list.forEach(p => {
    const c = document.createElement('div'); c.className = 'pc';
    const initials = p.name.split(' ').slice(0, 2).map(w => w[0]).join('').toUpperCase();
    const isBday = agdCheckIsBday(p);
    const cnt = agdApts.filter(a => a.patId == p.id).length;
    const pid = agdJsId(p.id);
    c.innerHTML = `<div class="pav ${isBday ? 'bday-av' : ''}">${isBday ? '🎂' : initials}</div>
      <div style="flex:1;min-width:0"><div class="pc-name">${esc(p.name)}${isBday ? ' 🎉' : ''}</div><div class="pc-meta">📱 ${p.wa || '—'}${p.cpf ? ' · 🪪 ' + formatarCPF(p.cpf) : ''} · ${cnt} consulta(s)</div></div>
      <div style="display:flex;gap:5px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end">
        <button class="btn btn-p btn-sm" onclick="agdQuickApt('${pid}');event.stopPropagation()">+ Consulta</button>
      </div>`;
    c.onclick = () => { navegarPara('pacs-agenda', document.getElementById('menu-pacs-agenda')); showPacDetail(p.id); };
    el.appendChild(c);
  });
}
function agdRenderHojeDia() {
  const td = agdTodayStr();
  const list = agdGetVisibleApts().filter(a=>a.date===td&&a.status!=='cancelled').sort(agdSortApt);
  const el = document.getElementById('todayList'); if (!el) return;
  if (!list.length) { el.innerHTML = emptyHTML('📭','Nenhuma consulta hoje.'); return; }
  const pen = list.filter(a=>!agdAptDone(a)); const don = list.filter(a=>agdAptDone(a));
  el.innerHTML = '';
  if (pen.length) el.appendChild(agdAptListEl(pen));
  if (don.length) {
    const seg = document.createElement('div'); seg.className='seg';
    seg.innerHTML = '<div class="seg-title">✅ Finalizados</div>';
    seg.appendChild(agdAptListEl(don)); el.appendChild(seg);
  }
}

// ── AGENDA VIEW ───────────────────────────────────────────
function agdSyncCalendarToSelected() {
  agdMonthRef = new Date(agdDate.getFullYear(), agdDate.getMonth(), 1);
}

function agdPrevMonth() {
  agdMonthRef = new Date(agdMonthRef.getFullYear(), agdMonthRef.getMonth() - 1, 1);
  if (agdDate.getFullYear() !== agdMonthRef.getFullYear() || agdDate.getMonth() !== agdMonthRef.getMonth()) {
    agdDate = new Date(agdMonthRef.getFullYear(), agdMonthRef.getMonth(), 1, 12, 0, 0);
  }
  renderMonthCalendar();
  agdRenderAgdDay();
}

function agdNextMonth() {
  agdMonthRef = new Date(agdMonthRef.getFullYear(), agdMonthRef.getMonth() + 1, 1);
  if (agdDate.getFullYear() !== agdMonthRef.getFullYear() || agdDate.getMonth() !== agdMonthRef.getMonth()) {
    agdDate = new Date(agdMonthRef.getFullYear(), agdMonthRef.getMonth(), 1, 12, 0, 0);
  }
  renderMonthCalendar();
  agdRenderAgdDay();
}

function agdGoCurrentMonth() {
  const now = new Date();
  agdDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0);
  agdSyncCalendarToSelected();
  renderMonthCalendar();
  agdRenderAgdDay();
}

function renderMonthCalendar() {
  const wrap = document.getElementById('monthCalendar');
  if (!wrap) return;
  const label = document.getElementById('agdMonthLbl');
  const base = new Date(agdMonthRef.getFullYear(), agdMonthRef.getMonth(), 1, 12, 0, 0);
  if (label) label.textContent = base.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });

  const week = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
  const firstDow = base.getDay();
  const monthDays = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
  let html = week.map(d => `<div class="cal-weekday">${d}</div>`).join('');

  for (let i = 0; i < firstDow; i++) html += '<div class="cal-day empty"></div>';

  for (let day = 1; day <= monthDays; day++) {
    const ds = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
    const dayApts = agdGetVisibleApts().filter(a => a.date === ds && a.status !== 'cancelled');
    const hasPending = dayApts.some(a => !agdAptDone(a));
    const hasDone = dayApts.some(a => agdAptDone(a));
    const isSelected = ds === agdFmtDate(agdDate);
    const isToday = ds === agdTodayStr();
    const classes = ['cal-day'];
    if (isSelected) classes.push('selected');
    if (isToday) classes.push('today');
    if (hasPending) classes.push('has-pending');
    if (hasDone) classes.push('has-done');
    const subtitle = dayApts.length ? `${dayApts.length} consulta${dayApts.length > 1 ? 's' : ''}` : '&nbsp;';
    html += `
      <button class="${classes.join(' ')}" onclick="agdOnDayClick('${ds}', event)">
        <span class="cal-day-num">${day}</span>
        <span class="cal-day-sub">${subtitle}</span>
        <span class="cal-dot-row">
          ${hasPending ? '<span class="cal-dot dot-pending"></span>' : ''}
          ${hasDone ? '<span class="cal-dot dot-done"></span>' : ''}
        </span>
      </button>`;
  }

  const totalCells = firstDow + monthDays;
  const tail = (7 - (totalCells % 7)) % 7;
  for (let i = 0; i < tail; i++) html += '<div class="cal-day empty"></div>';
  wrap.innerHTML = html;
}

// ── Popup rápido ao clicar num dia com agendamento ──────────────────────
let agdPopupAberto = null;

function agdFecharPopupDia() {
  if (agdPopupAberto) { agdPopupAberto.backdrop.remove(); agdPopupAberto = null; }
  document.removeEventListener('keydown', agdEscFechaPopup, true);
}

function agdEscFechaPopup(ev) {
  if (ev.key === 'Escape') agdFecharPopupDia();
}

function agdOnDayClick(ds, ev) {
  agdSelectCalendarDay(ds);

  const dayApts = agdGetVisibleApts().filter(a => a.date === ds && a.status !== 'cancelled').sort(agdSortApt);
  agdFecharPopupDia();
  if (!dayApts.length) return;

  const container = document.getElementById('agdCalendarCard');
  if (!container) return;

  const [ano, mes, dia] = ds.split('-');
  const backdrop = document.createElement('div');
  backdrop.className = 'agd-day-popup-backdrop';
  backdrop.onclick = (e) => { if (e.target === backdrop) agdFecharPopupDia(); };
  backdrop.innerHTML = `
    <div class="agd-day-popup">
      <div class="agd-day-popup-title">
        <span>${dia}/${mes}/${ano} — ${dayApts.length} consulta${dayApts.length > 1 ? 's' : ''}</span>
        <button type="button" class="agd-day-popup-fechar" onclick="agdFecharPopupDia()">✕</button>
      </div>
      <div class="agd-day-popup-list">
        ${dayApts.map(a => `
          <div class="agd-day-popup-item">
            <span class="agd-day-popup-hora">${esc(a.time || '--:--')}</span>
            <div>
              <div class="agd-day-popup-nome">${esc(a.patName || 'Paciente')}</div>
              <div class="agd-day-popup-prof">👤 ${esc(agdGetProfessionalName(a) || 'Profissional')}</div>
            </div>
          </div>
        `).join('')}
      </div>
    </div>`;
  container.appendChild(backdrop);

  agdPopupAberto = { backdrop };
  document.addEventListener('keydown', agdEscFechaPopup, true);
}

function agdSelectCalendarDay(ds) {
  agdDate = new Date(ds + 'T12:00:00');
  agdSyncCalendarToSelected();
  renderMonthCalendar();
  agdRenderAgdDay();
}

function agdRenderAgdDay() {
  const ds = agdFmtDate(agdDate);
  const opts = { weekday:'long', day:'2-digit', month:'long', year:'numeric' };
  const el = document.getElementById('agdDisp'); if (el) el.textContent = agdDate.toLocaleDateString('pt-BR', opts);
  const pk = document.getElementById('agdPicker'); if (pk) pk.value = ds;
  const list = agdGetVisibleApts().filter(a => a.date === ds && a.status !== 'cancelled').sort(agdSortApt);
  const el2 = document.getElementById('agdDayList'); if (!el2) return;
  if (!list.length) { el2.innerHTML = emptyHTML('📭','Nenhuma consulta para este dia.'); return; }

  const pen = list.filter(a => !agdAptDone(a));
  const done = list.filter(a => agdAptDone(a));
  el2.innerHTML = '';

  if (pen.length) {
    const seg = document.createElement('div');
    seg.className = 'seg';
    seg.innerHTML = '<div class="seg-title">📌 Agendadas</div>';
    seg.appendChild(agdAptListEl(pen));
    el2.appendChild(seg);
  }
  if (done.length) {
    const seg = document.createElement('div');
    seg.className = 'seg';
    seg.innerHTML = '<div class="seg-title">✅ Concluídas</div>';
    seg.appendChild(agdAptListEl(done));
    el2.appendChild(seg);
  }
}
function chgDate(d) { agdDate.setDate(agdDate.getDate()+d); agdSyncCalendarToSelected(); renderMonthCalendar(); agdRenderAgdDay(); }
function agdToday() { agdGoCurrentMonth(); }
function agdFromPicker() { const val=document.getElementById('agdPicker').value; if(val){agdDate=new Date(val+'T12:00:00'); agdSyncCalendarToSelected(); renderMonthCalendar(); agdRenderAgdDay();} }

function renderFullAgenda() {
  const q = (document.getElementById('agdSearch')?.value||'').toLowerCase();
  const sorted = [...agdGetVisibleApts()].filter(a=>{
    if(a.status==='cancelled') return false;
    const p = agdGetPat(a);
    const profName = agdGetProfessionalName(a).toLowerCase();
    return !q || p.name.toLowerCase().includes(q) || profName.includes(q);
  }).sort((a,b)=>a.date.localeCompare(b.date)||a.time.localeCompare(b.time));
  const el = document.getElementById('fullAgd'); if(!el) return;
  if (!sorted.length) { el.innerHTML = emptyHTML('📭','Nenhuma consulta encontrada.'); return; }
  el.innerHTML = '';
  const byDate = {};
  sorted.forEach(a=>{if(!byDate[a.date])byDate[a.date]=[];byDate[a.date].push(a);});
  Object.entries(byDate).forEach(([d,list])=>{
    const isToday = d===agdTodayStr();
    const dt = new Date(d+'T12:00:00');
    const lbl = document.createElement('div');
    lbl.style.cssText=`font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.5px;color:${isToday?'var(--primary)':'var(--text2)'};margin:16px 0 7px`;
    lbl.textContent = (isToday?'📌 HOJE — ':'')+dt.toLocaleDateString('pt-BR',{weekday:'long',day:'2-digit',month:'long',year:'numeric'});
    el.appendChild(lbl); el.appendChild(agdAptListEl(list,true));
  });
}

// ── APT ITEMS ─────────────────────────────────────────────
function agdAptListEl(list,showDate=false) {
  const ul = document.createElement('div'); ul.className='aptlist';
  list.forEach(a=>ul.appendChild(agdAptItem(a,showDate))); return ul;
}
function agdAptItem(apt,showDate=false) {
  const div = document.createElement('div');
  const done = agdAptDone(apt);
  div.className = `apt ${done?'done':''} ${apt.status==='cancelled'?'cancelled':''}`;
  const p = agdGetPat(apt);
  const msg = agdBuildWaMsg(p.name,apt.date,apt.time);
  const wl = `https://api.whatsapp.com/send?phone=55${p.wa}&text=${encodeURIComponent(msg)}`;
  const slbl = done?'Finalizado':(apt.status==='cancelled'?'Cancelado':'Agendado');
  const scls = done?'sb-d':(apt.status==='cancelled'?'sb-c':'sb-p');
  const dateDisp = showDate?`<div style="font-size:10px;color:var(--muted)">${apt.date.split('-').reverse().join('/')}</div>`:'';
  const professionalName = agdGetProfessionalName(apt);
  const professionalInfo = professionalName ? `<div style="font-size:11px;color:var(--text2);margin-top:2px;">👨‍⚕️ ${esc(professionalName)}</div>` : '';
  const aid = agdJsId(apt.id);
  const podeAbrirProntuario = !isReceptionUser();
  div.innerHTML = `
    <div class="apt-time">${apt.time}</div>
    <div class="apt-bar"></div>
    <div class="apt-info">${dateDisp}<div class="apt-name${podeAbrirProntuario ? ' apt-name-clicavel' : ''}"${podeAbrirProntuario ? ` onclick="iniciarAtendimento('${agdJsId(apt.patId)}', event)" title="Iniciar atendimento"` : ''}>${esc(p.name)}</div>${professionalInfo}${apt.obs?`<div class="apt-obs">${esc(apt.obs)}</div>`:''}</div>
    <span class="sbadge ${scls}">${slbl}</span>
    <div class="apt-acts">
      ${podeAbrirProntuario ? `<button class="btn btn-primary btn-sm" onclick="iniciarAtendimento('${agdJsId(apt.patId)}', event)" title="Iniciar atendimento">🩺 Atender</button>` : ''}
      ${!done&&p.wa?`<a href="${wl}" target="_blank" class="btn btn-wa btn-sm" title="Confirmar via WhatsApp" style="text-decoration:none">📲</a>`:''}
      <button class="btn btn-w btn-sm" onclick="openAptModal('${aid}')" title="Editar">✏️</button>
      <button class="btn btn-g btn-sm" onclick="openRescModal('${aid}')" title="Reagendar">🔄</button>
      <button class="btn btn-d btn-sm" onclick="delApt('${aid}')" title="Excluir">🗑️</button>
    </div>`;
  return div;
}

// ── ALERTS ────────────────────────────────────────────────
function agdCheckBdays() {
  const now=new Date();
  const md=`${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
  const bdays=agdPacs.filter(p=>{
    if(!p.birth)return false;
    const bd=new Date(p.birth+'T12:00:00');
    return `${String(bd.getMonth()+1).padStart(2,'0')}-${String(bd.getDate()).padStart(2,'0')}`===md;
  });
  agdRenderAlerts(bdays,null);
  agdMostrarModalAniversariantesSeNecessario(bdays);
}

// Mostra o modal central de aniversariantes uma única vez por dia (não fica
// reaparecendo toda vez que a agenda recarrega durante o mesmo dia).
function agdMostrarModalAniversariantesSeNecessario(bdays) {
  if (!bdays || !bdays.length || !usuarioLogado?.cloudId) return;
  const hoje = agdTodayStr();
  const chave = `aniversario_modal_${usuarioLogado.cloudId}_${hoje}`;
  if (localStorage.getItem(chave)) return;
  localStorage.setItem(chave, '1');

  const titulo = document.getElementById('titulo-modal-aniversariantes');
  if (titulo) titulo.textContent = bdays.length > 1 ? '🎂 Aniversariantes de Hoje!' : '🎂 Aniversariante de Hoje!';

  const lista = document.getElementById('lista-aniversariantes');
  if (lista) {
    lista.innerHTML = bdays.map(p => {
      const msg = agdBuildBdayMsg(p);
      const wl = `https://api.whatsapp.com/send?phone=55${p.wa}&text=${encodeURIComponent(msg)}`;
      return `<div class="aniversariante-item">
        <div class="aniversariante-nome">🎉 ${esc(p.name)}</div>
        ${p.wa
          ? `<a href="${wl}" target="_blank" class="btn btn-bday btn-sm" style="text-decoration:none">📲 Enviar Parabéns</a>`
          : '<span style="font-size:11px;color:var(--muted)">Sem WhatsApp cadastrado</span>'}
      </div>`;
    }).join('');
  }

  const modal = document.getElementById('modal-aniversariantes');
  if (modal) modal.style.display = 'flex';
}

function fecharModalAniversariantes() {
  const modal = document.getElementById('modal-aniversariantes');
  if (modal) modal.style.display = 'none';
}
function agdCheckConfirms() {
  const td=agdTodayStr(); const now=new Date();
  const toConf=agdGetVisibleApts().filter(a=>{
    if(a.date!==td||a.status==='cancelled')return false;
    const[h,m]=a.time.split(':').map(Number);
    const at=new Date(); at.setHours(h,m,0,0);
    const diff=(at-now)/60000;
    return diff>=0&&diff<=300;
  });
  agdRenderAlerts(null,toConf);
}
function agdRenderAlerts(bdays,confApts) {
  const box=document.getElementById('alertsBox'); if(!box)return;
  box.innerHTML='';
  if(bdays&&bdays.length){
    const div=document.createElement('div'); div.className='alert alert-bday';
    const itens=bdays.map(p=>{
      const msg=agdBuildBdayMsg(p);
      const wl=`https://api.whatsapp.com/send?phone=55${p.wa}&text=${encodeURIComponent(msg)}`;
      return `<div style="display:flex;align-items:center;gap:9px;margin-top:7px"><span>🎂 <strong>${esc(p.name)}</strong></span>${p.wa?`<a href="${wl}" target="_blank" class="btn btn-bday btn-sm" style="text-decoration:none">🎉 Parabéns</a>`:''}</div>`;
    }).join('');
    div.innerHTML=`<div style="font-size:20px">🎉</div><div class="alert-body"><div class="alert-title">Aniversariantes de Hoje! 🎂</div>${itens}</div><button class="alert-close" onclick="this.parentElement.remove()">×</button>`;
    box.appendChild(div);
  }
  if(confApts&&confApts.length){
    const div=document.createElement('div'); div.className='alert alert-warn';
    const itens=confApts.map(a=>{
      const p=agdGetPat(a);
      const msg=agdBuildWaMsg(p.name,a.date,a.time);
      const wl=`https://api.whatsapp.com/send?phone=55${p.wa}&text=${encodeURIComponent(msg)}`;
      return `<div style="display:flex;align-items:center;gap:9px;margin-top:7px;flex-wrap:wrap"><span>⏰ <strong>${esc(p.name)}</strong> — ${a.time}</span>${p.wa?`<a href="${wl}" target="_blank" class="btn btn-wa btn-sm" style="text-decoration:none">📲 Confirmar</a>`:'<span style="font-size:11px;color:var(--muted)">Sem WhatsApp</span>'}</div>`;
    }).join('');
    div.innerHTML=`<div style="font-size:20px">⚠️</div><div class="alert-body"><div class="alert-title">Consultas nos próximos minutos — envie confirmação:</div>${itens}</div><button class="alert-close" onclick="this.parentElement.remove()">×</button>`;
    box.appendChild(div);
  }
}

// ── TOAST (Agenda + sistema) ──────────────────────────────
function agdToast(type,title,msg) {
  const c=document.getElementById('toasts');
  if (!c) return;
  const d=document.createElement('div'); d.className=`toast toast-${type}`;
  d.innerHTML=`<div class="toast-body"><div class="toast-ttl">${title}</div>${msg?`<div style="opacity:.85">${msg}</div>`:''}</div>`;
  c.appendChild(d);
  setTimeout(()=>{d.style.animation='slideOut .3s ease forwards';setTimeout(()=>d.remove(),300);},4000);
}

// ── HELPERS (Agenda) ─────────────────────────────────────
function agdTodayStr(){return agdFmtDate(new Date());}
function agdFmtDate(d){return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;}
function agdFmtBirth(s){if(!s)return'';const d=new Date(s+'T12:00:00');return d.toLocaleDateString('pt-BR',{day:'2-digit',month:'long',year:'numeric'});}
function agdAptDone(a){const now=new Date();const[h,m]=a.time.split(':').map(Number);const end=new Date(a.date+'T00:00:00');end.setHours(h+1,m,0,0);return now>=end;}
function agdSortApt(a,b){return a.time.localeCompare(b.time);}
function agdGetPat(a){return agdPacs.find(p=>p.id==a.patId)||{name:a.patName||'—',wa:a.patWa||'',cpf:''};}
function agdCheckIsBday(p){if(!p.birth)return false;const now=new Date();const bd=new Date(p.birth+'T12:00:00');return bd.getMonth()===now.getMonth()&&bd.getDate()===now.getDate();}
function agdBuildWaMsg(nome,date,hora){const base=agdCfg.waMsg||'Olá {nome}! 😊 Você tem consulta hoje, {data}, às {hora}. Confirme sua presença. Até logo! 🌿';return base.replace(/{nome}/gi,nome).replace(/{data}/gi,date.split('-').reverse().join('/')).replace(/{hora}/gi,hora);}
function agdBuildBdayMsg(p){const base=agdCfg.bdayMsg||'🎂 Olá {nome}! Nossa equipe deseja a você um feliz aniversário! Saúde e alegria. Parabéns! 🎊';return base.replace(/{nome}/gi,p.name);}
function agdJsId(v){return String(v ?? '').split('\\').join('\\\\').split("'").join("\\'");}

// ══ SETUP DE LISTENERS ═════════════════════════════════════
function setupFormListeners() {
  document.getElementById('form-paciente').addEventListener('submit', salvarPaciente);
  document.getElementById('form-anamnese').addEventListener('submit', salvarAnamnese);
  document.getElementById('form-evolucao').addEventListener('submit', salvarEvolucao);
}

// ══ CHECKBOXES ════════════════════════════════════════════
function setupCheckboxGroups() {
  [
    { groupId: 'cog-group',  hiddenId: 'queixas_cognitivas' },
    { groupId: 'afet-group', hiddenId: 'queixas_afetivo_emocionais' }
  ].forEach(({ groupId, hiddenId }) => {
    document.getElementById(groupId).querySelectorAll('input[type="checkbox"]').forEach(cb => {
      cb.addEventListener('change', () => {
        const checked = Array.from(document.getElementById(groupId).querySelectorAll('input[type="checkbox"]:checked')).map(c => c.value);
        document.getElementById(hiddenId).value = checked.join(', ');
      });
    });
  });
}

// ══ MÁSCARAS ══════════════════════════════════════════════
function aplicarMascaras() {
  document.getElementById('cpf').addEventListener('input', (e) => {
    let val = e.target.value.replace(/\D/g, '');
    val = val.replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d{1,2})$/, '$1-$2');
    e.target.value = val;
  });
  ['telefone', 'contato_emergencia'].forEach(id => {
    const el = document.getElementById(id); if (!el) return;
    el.addEventListener('input', (e) => {
      let val = e.target.value.replace(/\D/g, '').slice(0, 11);
      if (val.length <= 10) val = val.replace(/(\d{2})(\d)/, '($1) $2').replace(/(\d{4})(\d)/, '$1-$2');
      else val = val.replace(/(\d{2})(\d)/, '($1) $2').replace(/(\d{5})(\d)/, '$1-$2');
      e.target.value = val;
    });
  });
  // Máscara CPF nos modais da agenda
  ['pmCpf','npCpf'].forEach(id => {
    const el = document.getElementById(id); if (!el) return;
    el.addEventListener('input', (e) => {
      let val = e.target.value.replace(/\D/g, '');
      val = val.replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d{1,2})$/, '$1-$2');
      e.target.value = val;
    });
  });
}

// ══ CAMPOS CONDICIONAIS ════════════════════════════════════
function calcularIdade() {
  const dataNasc = document.getElementById('data_nascimento').value;
  if (!dataNasc) return;
  const hoje = new Date(), nasc = new Date(dataNasc);
  let idade = hoje.getFullYear() - nasc.getFullYear();
  const mes = hoje.getMonth() - nasc.getMonth();
  if (mes < 0 || (mes === 0 && hoje.getDate() < nasc.getDate())) idade--;
  document.getElementById('idade').value = idade >= 0 ? idade : '';
}

function toggleQuantidadeFilhos() {
  document.getElementById('div-quantidade-filhos').style.display =
    document.getElementById('filhos').value === 'Sim' ? 'block' : 'none';
}

function toggleCondicional(selectId, divId, inverso = false) {
  const sel = document.getElementById(selectId);
  const div = document.getElementById(divId);
  if (!sel || !div) return;
  div.style.display = (inverso ? sel.value === 'Não' : sel.value === 'Sim') ? 'block' : 'none';
}

function atualizarCamposCondicionais() {
  const mapa = [
    { s:'alguem_doente_familia', d:'div-qual-doenca-familia' },
    { s:'alguem_internado_familia', d:'div-especificar-internacao' },
    { s:'doenca_hereditaria', d:'div-qual-doenca-hereditaria' },
    { s:'historico_transtorno_mental_familia', d:'div-transtorno-familia' },
    { s:'automutilacao', d:'div-motivo-automutilacao' },
    { s:'pensamento_suicida', d:'div-detalhes-suicidio' },
    { s:'possui_doenca', d:'div-qual-doenca' },
    { s:'cirurgia', d:'div-especificar-cirurgia' },
    { s:'hospitalizado', d:'div-hospitalizacao-detalhes' },
    { s:'tontura_convulsao', d:'div-motivo-tontura' },
    { s:'deficiencia', d:'div-qual-deficiencia' },
    { s:'dores_cabeca', d:'div-motivo-dores-cabeca' },
    { s:'ouve_vozes', d:'div-experiencia-vozes' },
    { s:'dorme_bem', d:'div-dificuldade-sono', inv:true },
    { s:'sono_qualidade', d:'div-motivo-sono-ruim', inv:true },
    { s:'desmaio', d:'div-motivo-desmaio' },
    { s:'usa_medicamento', d:'div-quais-medicamentos' },
    { s:'fuma', d:'div-detalhes-fumo' },
    { s:'bebe_alcool', d:'div-alcool-detalhes' },
    { s:'outras_drogas', d:'div-drogas-detalhes' },
    { s:'bebe_cafe', d:'div-detalhes-cafe' },
    { s:'tratamento_anterior', d:'div-detalhes-tratamento' },
    { s:'violencia_fisica', d:'div-detalhes-violencia' },
    { s:'abuso_sexual', d:'div-detalhes-abuso' },
    { s:'perdeu_controle', d:'div-situacao-perdeu-controle' },
  ];
  mapa.forEach(({ s, d, inv }) => {
    const sel = document.getElementById(s);
    const div = document.getElementById(d);
    if (!sel || !div) return;
    div.style.display = (inv ? sel.value === 'Não' : sel.value === 'Sim') ? 'block' : 'none';
  });
}

// ══ UTILITÁRIOS ════════════════════════════════════════════
function v(id) { const el = document.getElementById(id); return el ? el.value : ''; }
function formatarCPF(cpf) {
  if (!cpf) return '';
  return String(cpf).replace(/\D/g,'').replace(/(\d{3})(\d{3})(\d{3})(\d{2})/,'$1.$2.$3-$4');
}
function formatarData(data) {
  if (!data) return '';
  const [ano, mes, dia] = data.split('-');
  return `${dia}/${mes}/${ano}`;
}
function formatarDataHora(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return '';
  const dia = String(d.getDate()).padStart(2, '0');
  const mes = String(d.getMonth() + 1).padStart(2, '0');
  const ano = d.getFullYear();
  const hora = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${dia}/${mes}/${ano} às ${hora}:${min}`;
}
function esc(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

// Valida um CPF de verdade (dígitos verificadores), não só a quantidade de números.
function validarCPF(cpf) {
  const digits = String(cpf || '').replace(/\D/g, '');
  if (digits.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false; // 000.000.000-00, 111.111.111-11 etc.

  const calcularDigito = (base) => {
    let soma = 0;
    let peso = base.length + 1;
    for (const num of base) { soma += Number(num) * peso; peso--; }
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };

  const primeiros9 = digits.slice(0, 9);
  const digito1 = calcularDigito(primeiros9);
  const digito2 = calcularDigito(primeiros9 + digito1);

  return digits === primeiros9 + String(digito1) + String(digito2);
}

// Liga a checagem em tempo real: enquanto digita, mostra se o CPF é válido ou não.
// idCampo = id do <input>, idAviso = id do elemento onde o aviso aparece.
function ativarValidacaoCPFAoVivo(idCampo, idAviso) {
  const campo = document.getElementById(idCampo);
  const aviso = document.getElementById(idAviso);
  if (!campo || !aviso) return;
  campo.addEventListener('input', () => {
    const digits = campo.value.replace(/\D/g, '');
    if (digits.length < 11) { aviso.textContent = ''; aviso.className = 'cpf-aviso'; return; }
    if (validarCPF(digits)) {
      aviso.textContent = '✅ CPF válido';
      aviso.className = 'cpf-aviso cpf-aviso-ok';
    } else {
      aviso.textContent = '⚠️ CPF inválido — confira os números';
      aviso.className = 'cpf-aviso cpf-aviso-erro';
    }
  });
}
function emptyHTML(ic,txt) { return `<div class="empty"><div class="empty-ic">${ic}</div><p>${txt}</p></div>`; }



// O modal de encaminhamento só fecha pelos botões "Cancelar"/"Fechar" — clicar fora
// dele não fecha mais, para não arriscar perder o que já foi preenchido sem querer.


// aplicar permissões após login
function aplicarPermissoes(usuario){
  usuarioLogado = usuario;
  const role = usuario?.role || '';
  const isAdmin = role === 'admin';
  const isReception = role === 'recepcao';
  document.querySelectorAll('.admin-only').forEach(el => {
    const display = el.dataset.adminDisplay || '';
    el.style.display = isAdmin ? display : 'none';
  });
  const toggle = (id, visible, display = '') => {
    const el = document.getElementById(id);
    if (el) el.style.display = visible ? display : 'none';
  };
  toggle('menu-agenda-hoje', !isReception);
  toggle('menu-pacs-agenda', !isReception);
  toggle('menu-lista', !isReception);
  toggle('menu-novo', true);
  toggle('menu-financeiro', !isReception);
  toggle('menu-recibos', !isReception);
  toggle('menu-config', !isReception);
  toggle('agenda-hoje', !isReception);
  toggle('pacs-agenda', !isReception);
  toggle('lista-pacientes', !isReception);
  toggle('novo-paciente', true);
  toggle('anamnese-paciente', !isReception);
  toggle('financeiro', !isReception);
  toggle('recibos', !isReception);
  toggle('configuracoes', !isReception);
  const title = document.querySelector('#agenda-view .section-title');
  if (title) title.textContent = isReception ? '📅 Agenda Geral da Clínica' : '📅 Agenda';
  const search = document.getElementById('agdSearch');
  if (search) search.placeholder = isReception ? 'Buscar paciente ou profissional...' : 'Buscar paciente...';
  const recepcaoHint = document.getElementById('aptReceptionHint');
  if (recepcaoHint) recepcaoHint.style.display = isReception ? 'block' : 'none';
  agdRefreshProfessionalSelector();
  atualizarProfissionaisCadastroPaciente();
}

async function carregarStatusPlano() {
  const card = document.getElementById('card-plano-atual');
  const conteudo = document.getElementById('plano-info-conteudo');
  if (!card || !conteudo) return;
  try {
    const status = await ipcRenderer.invoke('obter-status-plano');
    if (!status || status.erro) { card.style.display = 'none'; return; }

    const badgeStatus = {
      ativa: '<span style="color:#1a7a3e;font-weight:700;">✅ Ativa</span>',
      inadimplente: '<span style="color:#b45309;font-weight:700;">⚠️ Pagamento pendente</span>',
      cancelada: '<span style="color:var(--danger);font-weight:700;">❌ Cancelada</span>',
      sem_assinatura: '<span style="color:var(--muted);font-weight:700;">Sem assinatura</span>'
    }[status.assinaturaStatus] || status.assinaturaStatus;

    const dataExp = status.acessoExpiraEm
      ? new Date(status.acessoExpiraEm).toLocaleDateString('pt-BR')
      : 'Sem vencimento';

    conteudo.innerHTML = `
      <div class="fr2" style="margin-bottom:10px;">
        <div><strong>Plano:</strong> ${esc(status.nomePlano)}</div>
        <div><strong>Status:</strong> ${badgeStatus}</div>
      </div>
      <div style="font-size:13px;color:var(--text2);margin-bottom:10px;">Renovação/vencimento: ${dataExp}</div>
      <div style="font-size:13px;">👤 Profissionais: <strong>${status.profissionais.usados}/${status.profissionais.limite}</strong></div>
      <div style="font-size:13px;">🧾 Recepção: <strong>${status.recepcao.usados}/${status.recepcao.limite}</strong></div>
    `;
    card.style.display = 'block';
  } catch (err) {
    console.error('Erro ao carregar status do plano:', err);
    card.style.display = 'none';
  }
}

async function abrirLinkExterno(url) {
  try {
    const res = await ipcRenderer.invoke('abrir-link-externo', url);
    if (!res?.success) alert(res?.message || 'Não foi possível abrir o link.');
  } catch (err) {
    alert('Erro ao abrir o link.');
  }
}

async function abrirPortalAssinatura() {
  try {
    const res = await ipcRenderer.invoke('abrir-portal-assinatura');
    if (!res?.success) alert(res?.message || 'Não foi possível abrir o portal de assinatura.');
  } catch (err) {
    alert('Erro ao abrir o portal de assinatura.');
  }
}

async function listarUsuarios() {
  if (usuarioLogado?.role !== 'admin') return;
  const container = document.getElementById('lista-usuarios');
  if (!container) return;
  container.innerHTML = '<div class="fin-empty-note">Carregando usuários...</div>';
  const usuarios = await ipcRenderer.invoke('listar-usuarios');
  if (!usuarios.length) {
    container.innerHTML = '<div class="empty-state" style="padding:20px 10px;"><p>Nenhum usuário cadastrado.</p></div>';
    return;
  }
  container.innerHTML = usuarios.map(user => {
    const isSelf = String(user.id) === String(usuarioLogado.cloudId);
    const roleLabel = user.role === 'admin' ? 'Administrador' : (user.role === 'recepcao' ? 'Recepção' : 'Profissional');
    return `
      <div class="user-admin-card">
        <div>
          <div class="user-admin-name">${esc(user.nome || 'Sem nome')}</div>
          <div class="user-admin-meta">${esc(user.usuario || '')} · Criado em ${formatarData((user.created_at || '').slice(0,10)) || '—'}</div>
        </div>
        <div class="user-admin-side">
          <span class="user-role-badge ${user.role === 'admin' ? 'user-role-admin' : 'user-role-common'}">${roleLabel}</span>
          <div class="user-admin-actions">
            <select class="fc user-role-select" ${isSelf ? 'disabled' : ''} onchange="alterarRoleUsuario('${user.id}', this.value)">
              <option value="admin" ${user.role === 'admin' ? 'selected' : ''}>Administrador</option>
              <option value="user" ${user.role === 'user' ? 'selected' : ''}>Profissional</option>
              <option value="recepcao" ${user.role === 'recepcao' ? 'selected' : ''}>Recepção</option>
            </select>
            <button class="btn btn-outline btn-sm" onclick="resetarSenhaUsuario('${user.id}', '${agdJsId(user.nome || user.usuario || 'usuário')}')">🔑 Resetar senha</button>
            <button class="btn btn-danger btn-sm" ${isSelf ? 'disabled' : ''} onclick="deletarUsuario('${user.id}', '${agdJsId(user.nome || user.usuario || 'usuário')}')">🗑️ Excluir</button>
          </div>
        </div>
      </div>`;
  }).join('');
}

async function criarUsuarioAdmin() {
  const nome = document.getElementById('admin-nome').value.trim();
  const email = document.getElementById('admin-usuario').value.trim().toLowerCase();
  const senha = document.getElementById('admin-senha').value;
  const role = document.getElementById('admin-role').value;
  const feedback = document.getElementById('admin-feedback');
  feedback.style.display = 'none';
  if (!nome || !email || senha.length < 6) {
    feedback.textContent = 'Preencha nome, e-mail e senha com no mínimo 6 caracteres.';
    feedback.className = 'admin-feedback admin-feedback-error';
    feedback.style.display = 'block';
    return;
  }
  if (!isValidEmail(email)) {
    feedback.textContent = 'Informe um e-mail válido.';
    feedback.className = 'admin-feedback admin-feedback-error';
    feedback.style.display = 'block';
    return;
  }
  const res = await ipcRenderer.invoke('criar-usuario', { nome, email, senha, role });
  if (!res.success) {
    feedback.textContent = res.message || 'Não foi possível criar o usuário.';
    feedback.className = 'admin-feedback admin-feedback-error';
    feedback.style.display = 'block';
    return;
  }
  ['admin-nome','admin-usuario','admin-senha'].forEach(id => document.getElementById(id).value = '');
  document.getElementById('admin-role').value = 'user';
  feedback.textContent = '✅ Usuário criado com sucesso.';
  feedback.className = 'admin-feedback admin-feedback-success';
  feedback.style.display = 'block';
  await listarUsuarios();
}

async function alterarRoleUsuario(usuarioId, role) {
  const res = await ipcRenderer.invoke('admin-atualizar-role', { usuarioId, role });
  if (!res.success) {
    agdToast('d', 'Erro', res.message || 'Não foi possível alterar o perfil.');
    await listarUsuarios();
    return;
  }
  agdToast('s', '✅ Perfil atualizado', 'Permissão alterada com sucesso.');
  await listarUsuarios();
}

async function resetarSenhaUsuario(usuarioId, nome) {
  const novaSenha = prompt(`Digite a nova senha para ${nome}:`);
  if (novaSenha == null) return;
  if (novaSenha.trim().length < 6) {
    alert('A senha precisa ter pelo menos 6 caracteres.');
    return;
  }
  const res = await ipcRenderer.invoke('admin-resetar-senha', { usuarioId, novaSenha: novaSenha.trim() });
  if (!res.success) {
    agdToast('d', 'Erro', res.message || 'Não foi possível resetar a senha.');
    return;
  }
  agdToast('s', '✅ Senha redefinida', `Senha atualizada para ${nome}.`);
}

async function deletarUsuario(usuarioId, nome) {
  if (!confirm(`Excluir o usuário ${nome}? Esta ação remove também os dados vinculados.`)) return;
  const res = await ipcRenderer.invoke('admin-deletar-usuario', usuarioId);
  if (!res.success) {
    agdToast('d', 'Erro', res.message || 'Não foi possível excluir o usuário.');
    return;
  }
  agdToast('s', '✅ Usuário excluído', `${nome} foi removido do sistema.`);
  await listarUsuarios();
}
