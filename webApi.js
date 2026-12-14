/**
 * webApi.js — versão para navegador do "main.js".
 * Implementa a mesma interface que o renderer.js já usa (ipcRenderer.invoke),
 * só que falando direto com a API na nuvem via fetch, sem passar pelo Electron.
 *
 * Troque a URL abaixo se você hospedar sua própria API em outro endereço.
 */
(function () {
  const API_URL = 'https://sistema-clinico-jyml.onrender.com';

  // ── Sessão (guardada no navegador, sobrevive a recarregar a página) ──────
  function getToken() { return localStorage.getItem('clinico_token'); }
  function getUsuario() {
    try { return JSON.parse(localStorage.getItem('clinico_usuario') || 'null'); } catch { return null; }
  }
  function setSessao(token, usuario) {
    localStorage.setItem('clinico_token', token);
    localStorage.setItem('clinico_usuario', JSON.stringify(usuario));
  }
  function limparSessao() {
    localStorage.removeItem('clinico_token');
    localStorage.removeItem('clinico_usuario');
  }

  async function api(method, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const resp = await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await resp.json(); } catch { /* resposta vazia */ }
    if (!resp.ok) throw new Error(data?.erro || `Erro ${resp.status} ao falar com o servidor.`);
    return data;
  }

  function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || ''));
  }

  function scopedConfigKey(userId, chave) { return `${userId}::${chave}`; }

  // ── Utilidades para os recursos "de arquivo" (substituem fs/dialog/shell) ──

  function lerArquivoComoBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  function baixarBase64ComoArquivo(base64, nomeArquivo, mimeType) {
    const link = document.createElement('a');
    link.href = `data:${mimeType || 'application/octet-stream'};base64,${base64}`;
    link.download = nomeArquivo || 'arquivo';
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  function abrirHtmlEmNovaAba(htmlContent) {
    const win = window.open('', '_blank');
    if (!win) { alert('Seu navegador bloqueou a abertura de uma nova aba. Permita pop-ups para este site.'); return null; }
    win.document.open();
    win.document.write(htmlContent);
    win.document.close();
    return win;
  }

  // ── Implementação de cada canal ──────────────────────────────────────────

  const handlers = {
    // AUTENTICAÇÃO
    async 'registrar-clinica'({ nomeClinica, nomeAdmin, email, senha }) {
      try {
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!isValidEmail(cleanEmail)) return { success: false, message: 'Informe um e-mail válido.' };
        await api('POST', '/auth/registrar-clinica', { nomeClinica, nomeAdmin, email: cleanEmail, senha });
        return { success: true };
      } catch (e) { return { success: false, message: e.message }; }
    },

    async 'login'({ email, senha }) {
      try {
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!isValidEmail(cleanEmail)) return { success: false, message: 'Informe um e-mail válido.' };
        const data = await api('POST', '/auth/login', { email: cleanEmail, senha });
        const usuario = { id: data.usuarioId, cloudId: data.usuarioId, nome: data.nome, usuario: cleanEmail, role: data.role };
        setSessao(data.token, usuario);
        return { success: true, usuario };
      } catch (e) { return { success: false, message: e.message || 'E-mail ou senha incorretos.' }; }
    },

    async 'obter-status-plano'() {
      try { return await api('GET', '/billing/status'); }
      catch (e) { return { erro: e.message }; }
    },
    async 'verificar-atualizacao'() {
      return { temAtualizacao: false }; // a versão web já é sempre a mais atual
    },
    async 'atualizar-link-meet'(id, link) {
      try { await api('PUT', `/pacientes/${id}/link-meet`, { link_meet: link }); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'janela-modo-atendimento'() { return { success: true }; },
    async 'abrir-link-externo'(url) {
      if (!/^https?:\/\//i.test(url)) return { success: false, message: 'URL inválida.' };
      window.open(url, '_blank', 'noopener,noreferrer');
      return { success: true };
    },
    async 'abrir-portal-assinatura'() {
      try {
        const data = await api('GET', '/billing/portal');
        if (data?.url) { window.open(data.url, '_blank'); return { success: true }; }
        return { success: false, message: 'Não foi possível obter o link do portal.' };
      } catch (e) {
        return { success: false, message: e.message };
      }
    },

    async 'logout'() { limparSessao(); return { success: true }; },

    // AGENDA
    async 'obter-agenda'() {
      try { return { success: true, agenda: await api('GET', '/agenda') }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'salvar-agenda'(agenda) {
      try { await api('PUT', '/agenda', agenda); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'listar-profissionais-agenda'() {
      try { return await api('GET', '/usuarios/profissionais'); }
      catch { return []; }
    },

    // USUÁRIOS
    async 'alterar-usuario'() {
      return { success: false, message: 'A troca de e-mail de login ainda não está disponível nesta versão.' };
    },
    async 'alterar-senha'({ senhaAtual, novaSenha }) {
      try { await api('PUT', '/usuarios/minha-senha', { senhaAtual, novaSenha }); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'listar-usuarios'() { return api('GET', '/usuarios'); },
    async 'criar-usuario'({ nome, email, senha, role }) {
      try {
        const data = await api('POST', '/usuarios', { nome, email, senha, role });
        return { success: true, id: data.id };
      } catch (e) { return { success: false, message: e.message }; }
    },
    async 'admin-atualizar-role'({ usuarioId, role }) {
      try { await api('PUT', `/usuarios/${usuarioId}/role`, { role }); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'admin-resetar-senha'({ usuarioId, novaSenha }) {
      try { await api('PUT', `/usuarios/${usuarioId}/senha`, { novaSenha }); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'admin-deletar-usuario'(usuarioId) {
      try { await api('DELETE', `/usuarios/${usuarioId}`); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },

    // CONFIGURAÇÕES (usa o próprio id da nuvem para escopo, sem conceito de "id local")
    async 'obter-config'(arg) {
      const chave = typeof arg === 'object' && arg !== null ? arg.chave : arg;
      const usuario = getUsuario();
      if (!usuario) return null;
      try {
        const scoped = await api('GET', `/config/${encodeURIComponent(scopedConfigKey(usuario.cloudId, chave))}`);
        return scoped?.valor ?? null;
      } catch { return null; }
    },
    async 'salvar-config'({ chave, valor }) {
      try {
        const usuario = getUsuario();
        await api('PUT', `/config/${encodeURIComponent(scopedConfigKey(usuario.cloudId, chave))}`, { valor });
        return { success: true };
      } catch (e) { return { success: false, message: e.message }; }
    },
    async 'obter-todas-configs'() {
      const usuario = getUsuario();
      if (!usuario) return {};
      try {
        const todas = await api('GET', '/config');
        const prefix = `${usuario.cloudId}::`;
        const configs = {};
        todas.forEach(({ chave: k, valor: v }) => { if (k.startsWith(prefix)) configs[k.slice(prefix.length)] = v; });
        return configs;
      } catch { return {}; }
    },
    async 'salvar-logo'(arg) {
      try {
        const base64Data = typeof arg === 'object' && arg !== null ? arg.base64Data : arg;
        await api('PUT', '/config/logo', { base64Data: base64Data || null });
        return { success: true };
      } catch (e) { return { success: false, message: e.message }; }
    },
    async 'obter-logo'() {
      try { return (await api('GET', '/config/logo')).base64 || null; } catch { return null; }
    },

    // PACIENTES
    async 'criar-paciente'(p) {
      try { const data = await api('POST', '/pacientes', p); return { success: true, id: data.id }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'listar-pacientes'() { return api('GET', '/pacientes'); },
    async 'buscar-paciente'(arg) {
      const id = typeof arg === 'object' && arg !== null ? arg.id : arg;
      const todos = await api('GET', '/pacientes');
      return todos.find(p => String(p.id) === String(id)) || null;
    },
    async 'atualizar-paciente'(id, p) {
      try { await api('PUT', `/pacientes/${id}`, p); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'deletar-paciente'(id) {
      try { await api('DELETE', `/pacientes/${id}`); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },

    // PERGUNTAS DINÂMICAS
    async 'listar-perguntas-dinamicas'(payload = {}) {
      const contexto = (payload && typeof payload === 'object' ? payload.contexto : payload) || 'paciente';
      try { return await api('GET', `/perguntas-dinamicas?contexto=${encodeURIComponent(contexto)}`); }
      catch { return []; }
    },
    async 'salvar-pergunta-dinamica'(payload = {}) {
      try {
        if (payload.id) {
          const data = await api('PUT', `/perguntas-dinamicas/${payload.id}`, payload);
          return { success: true, id: data.id };
        }
        const data = await api('POST', '/perguntas-dinamicas', payload);
        return { success: true, id: data.id };
      } catch (e) { return { success: false, message: e.message }; }
    },
    async 'excluir-pergunta-dinamica'(questionId) {
      try { await api('DELETE', `/perguntas-dinamicas/${questionId}`); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },

    // ANAMNESE
    async 'salvar-anamnese'(anamnese) {
      try { const data = await api('POST', '/anamneses', anamnese); return { success: true, id: data.id }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'buscar-anamnese'(pacienteId) { return api('GET', `/anamneses/${pacienteId}`); },
    async 'atualizar-anamnese'(id, anamnese) {
      try { await api('PUT', `/anamneses/${id}`, anamnese); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },

    // EVOLUÇÃO
    async 'adicionar-evolucao'(e) {
      try { const data = await api('POST', '/evolucoes', e); return { success: true, id: data.id }; }
      catch (e2) { return { success: false, message: e2.message }; }
    },
    async 'listar-evolucoes'(pacienteId) { return api('GET', `/evolucoes/${pacienteId}`); },
    async 'atualizar-evolucao'(id, e) {
      try { await api('PUT', `/evolucoes/${id}`, e); return { success: true }; }
      catch (e2) { return { success: false, message: e2.message }; }
    },
    async 'deletar-evolucao'(id) {
      try { await api('DELETE', `/evolucoes/${id}`); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },

    // DOCUMENTOS (usam <input type="file"> do navegador em vez do seletor nativo)
    async 'selecionar-documentos-evolucao'() {
      return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.accept = '.pdf,.jpg,.jpeg,.png';
        input.onchange = () => {
          const files = Array.from(input.files || []).map(file => ({
            name: file.name,
            size: file.size,
            mimeType: file.type || 'application/octet-stream',
            _file: file // guardado só em memória, nunca sai do navegador até o upload
          }));
          resolve(files);
        };
        input.click();
      });
    },
    async 'anexar-documentos-evolucao'(payload = {}) {
      try {
        const files = Array.isArray(payload.files) ? payload.files : [];
        if (!files.length) throw new Error('Nenhum arquivo foi selecionado.');
        const filesBase64 = await Promise.all(files.map(async f => ({
          name: f.name,
          mimeType: f.mimeType,
          base64: await lerArquivoComoBase64(f._file)
        })));
        const resultado = await api('POST', `/evolucoes/${payload.evolucaoId}/documentos`, { files: filesBase64 });
        return { success: true, documentos: resultado.documentos };
      } catch (e) { return { success: false, message: e.message }; }
    },
    async 'obter-conteudo-documento-evolucao'(documentId) {
      try { return await api('GET', `/evolucoes/documentos/${documentId}/conteudo`); }
      catch (e) { return { message: e.message }; }
    },
    async 'visualizar-documento-evolucao'(documentId) {
      try {
        const doc = await api('GET', `/evolucoes/documentos/${documentId}/conteudo`);
        const win = window.open();
        win.location.href = `data:${doc.mime_type};base64,${doc.base64}`;
        return { success: true };
      } catch (e) { return { success: false, message: e.message }; }
    },
    async 'baixar-documento-evolucao'(documentId) {
      try {
        const doc = await api('GET', `/evolucoes/documentos/${documentId}/conteudo`);
        baixarBase64ComoArquivo(doc.base64, doc.nome_original, doc.mime_type);
        return { success: true };
      } catch (e) { return { success: false, message: e.message }; }
    },
    async 'excluir-documento-evolucao'(documentId) {
      try { await api('DELETE', `/evolucoes/documentos/${documentId}`); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },

    // FINANCEIRO
    async 'listar-pagamentos'(arg = {}) {
      const { ano, mes } = arg || {};
      let query = '';
      if (ano && mes) query = `?dataInicio=${ano}-${String(mes).padStart(2, '0')}-01&dataFim=${ano}-${String(mes).padStart(2, '0')}-31`;
      else if (ano) query = `?dataInicio=${ano}-01-01&dataFim=${ano}-12-31`;
      return api('GET', `/pagamentos${query}`);
    },
    async 'criar-pagamento'(pg) {
      try {
        const competencia = pg.competencia || String(pg.data_pagamento || '').slice(0, 7);
        const data = await api('POST', '/pagamentos', { ...pg, competencia });
        return { success: true, id: data.id };
      } catch (e) { return { success: false, message: e.message }; }
    },
    async 'atualizar-pagamento'(id, pg) {
      try { await api('PUT', `/pagamentos/${id}`, pg); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'deletar-pagamento'(id) {
      try { await api('DELETE', `/pagamentos/${id}`); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'marcar-recibo-gerado'(id) {
      try { await api('PUT', `/pagamentos/${id}`, { recibo_gerado: true }); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'listar-despesas'(arg = {}) {
      const { ano, mes } = arg || {};
      let query = '';
      if (ano && mes) query = `?dataInicio=${ano}-${String(mes).padStart(2, '0')}-01&dataFim=${ano}-${String(mes).padStart(2, '0')}-31`;
      else if (ano) query = `?dataInicio=${ano}-01-01&dataFim=${ano}-12-31`;
      return api('GET', `/despesas${query}`);
    },
    async 'criar-despesa'(desp) {
      try { const data = await api('POST', '/despesas', desp); return { success: true, id: data.id }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'atualizar-despesa'(id, desp) {
      try { await api('PUT', `/despesas/${id}`, desp); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'deletar-despesa'(id) {
      try { await api('DELETE', `/despesas/${id}`); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'resumo-financeiro'(arg = {}) {
      const { ano, mes } = arg || {};
      let query = '';
      if (ano && mes) query = `?dataInicio=${ano}-${String(mes).padStart(2, '0')}-01&dataFim=${ano}-${String(mes).padStart(2, '0')}-31`;
      else if (ano) query = `?dataInicio=${ano}-01-01&dataFim=${ano}-12-31`;
      const [pagamentos, despesas] = await Promise.all([api('GET', `/pagamentos${query}`), api('GET', `/despesas${query}`)]);
      const totalEntradas = pagamentos.reduce((s, p) => s + Number(p.valor || 0), 0);
      const totalSaidas = despesas.reduce((s, d) => s + Number(d.valor || 0), 0);
      return {
        total_pagamentos: pagamentos.length, total_despesas: despesas.length,
        total_entradas: totalEntradas, total_saidas: totalSaidas,
        saldo: totalEntradas - totalSaidas, total_valor: totalEntradas
      };
    },
    async 'listar-pagamentos-periodo'({ dataInicio, dataFim }) {
      return api('GET', `/pagamentos?dataInicio=${encodeURIComponent(dataInicio)}&dataFim=${encodeURIComponent(dataFim)}`);
    },
    async 'listar-despesas-periodo'({ dataInicio, dataFim }) {
      return api('GET', `/despesas?dataInicio=${encodeURIComponent(dataInicio)}&dataFim=${encodeURIComponent(dataFim)}`);
    },

    // RECEBIMENTOS
    async 'listar-recebimentos-status'({ competencia } = {}) {
      const comp = competencia || new Date().toISOString().slice(0, 7);
      api('POST', '/agenda/sincronizar-recebimentos').catch(e => console.error(e));
      return api('GET', `/recebimentos?competencia=${encodeURIComponent(comp)}`);
    },
    async 'salvar-descricao-recebimento'({ recebimentoId, descricao }) {
      try { await api('PUT', `/recebimentos/${recebimentoId}`, { descricao: descricao || '' }); return { success: true }; }
      catch (e) { return { success: false, message: e.message }; }
    },
    async 'atualizar-recebimento-status'({ recebimentoId, descricao, pago }) {
      try {
        const todosRecebimentos = await api('GET', '/recebimentos');
        const existing = todosRecebimentos.find(r => String(r.id) === String(recebimentoId));
        if (!existing) return { success: false, message: 'Recebimento não encontrado.' };

        const referencia = existing.referencia || `recebimento:agendamento:${existing.agendamento_id || existing.id}`;
        const todosPacientes = await api('GET', '/pacientes');
        const cpfDigits = String(existing.paciente_cpf || '').replace(/\D/g, '');
        const pacienteDb = cpfDigits
          ? todosPacientes.find(p => String(p.cpf || '').replace(/\D/g, '') === cpfDigits)
          : todosPacientes.find(p => (p.nome_completo || '').toLowerCase() === (existing.paciente_nome || '').toLowerCase());
        const valorPrevisto = Number(existing.valor_previsto || pacienteDb?.valor_sessao || 0);
        const descricaoFinal = descricao || existing.descricao || 'Sessão agendada';

        const todosPagamentos = await api('GET', '/pagamentos');

        if (pago) {
          if (!valorPrevisto || Number(valorPrevisto) <= 0) {
            return { success: false, message: 'Defina o valor da sessão no cadastro do paciente antes de marcar como pago.' };
          }
          let pagamento = existing.pagamento_id ? todosPagamentos.find(p => String(p.id) === String(existing.pagamento_id)) : null;
          if (!pagamento) pagamento = todosPagamentos.find(p => p.referencia === referencia) || null;

          const payload = {
            paciente_id: pacienteDb?.id || null, paciente_nome: existing.paciente_nome || pacienteDb?.nome_completo || '',
            data_pagamento: new Date().toISOString().slice(0, 10), competencia: existing.competencia,
            valor: valorPrevisto, descricao: descricaoFinal, tipo: 'sessao', origem: 'recebimento',
            auto_recebimento: true, referencia
          };
          let pagamentoId;
          if (pagamento) { await api('PUT', `/pagamentos/${pagamento.id}`, payload); pagamentoId = pagamento.id; }
          else { const criado = await api('POST', '/pagamentos', payload); pagamentoId = criado.id; }

          await api('PUT', `/recebimentos/${recebimentoId}`, { descricao: descricaoFinal, pago: true, pagamentoId });
          return { success: true, pagamentoId };
        }

        const paraExcluir = todosPagamentos.filter(p =>
          (existing.pagamento_id && String(p.id) === String(existing.pagamento_id)) || (p.auto_recebimento && p.referencia === referencia));
        await Promise.all(paraExcluir.map(p => api('DELETE', `/pagamentos/${p.id}`)));
        await api('PUT', `/recebimentos/${recebimentoId}`, { descricao: descricaoFinal, pago: false, pagamentoId: null });
        return { success: true };
      } catch (e) { return { success: false, message: e.message }; }
    },

    // BACKUP (não se aplica à versão web — os dados já vivem só na nuvem)
    async 'exportar-backup'() {
      return { success: false, message: 'Exportar backup local não está disponível na versão web. O backup automático da nuvem já protege seus dados.' };
    },
    async 'importar-backup'() {
      return { success: false, message: 'Importar backup local não está disponível na versão web.' };
    },

    // PDF / RECIBO
    async 'obter-dados-pdf'(pacienteId) {
      try {
        const todosPacientes = await api('GET', '/pacientes');
        const paciente = todosPacientes.find(p => String(p.id) === String(pacienteId));
        if (!paciente) return { success: false, message: 'Paciente não encontrado.' };
        const usuario = getUsuario();
        const [anamnese, evolucoes, todasConfigs, perguntasPaciente, perguntasAnamnese] = await Promise.all([
          api('GET', `/anamneses/${pacienteId}`), api('GET', `/evolucoes/${pacienteId}`), api('GET', '/config'),
          api('GET', '/perguntas-dinamicas?contexto=paciente'), api('GET', '/perguntas-dinamicas?contexto=anamnese')
        ]);
        const prefix = `${usuario.cloudId}::`;
        const configs = {};
        todasConfigs.forEach(({ chave: k, valor: v }) => { if (k.startsWith(prefix)) configs[k.slice(prefix.length)] = v; });
        let logoBase64 = null;
        try { logoBase64 = (await api('GET', '/config/logo')).base64; } catch (_) {}
        return { success: true, paciente, anamnese, evolucoes, configs, logoBase64, dynamicQuestions: { paciente: perguntasPaciente, anamnese: perguntasAnamnese } };
      } catch (e) { return { success: false, message: e.message }; }
    },
    async 'obter-dados-recibo'(pacienteId) {
      try {
        const paciente = pacienteId ? (await api('GET', '/pacientes')).find(p => String(p.id) === String(pacienteId)) || null : null;
        const usuario = getUsuario();
        const todasConfigs = await api('GET', '/config');
        const prefix = `${usuario.cloudId}::`;
        const configs = {};
        todasConfigs.forEach(({ chave: k, valor: v }) => { if (k.startsWith(prefix)) configs[k.slice(prefix.length)] = v; });
        let logoBase64 = null;
        try { logoBase64 = (await api('GET', '/config/logo')).base64; } catch (_) {}
        return { success: true, paciente, configs, logoBase64 };
      } catch (e) { return { success: false, message: e.message }; }
    },

    // JANELAS / IMPRESSÃO (usa aba nova em vez de janela nativa)
    async 'abrir-janela-html'({ htmlContent }) {
      const win = abrirHtmlEmNovaAba(htmlContent);
      return { success: !!win };
    },
    async 'salvar-pdf-dialogo'() { return null; }, // não usado na versão web
    async 'exportar-pdf-prontuario'({ htmlContent }) {
      const win = abrirHtmlEmNovaAba(htmlContent);
      if (!win) return { success: false, message: 'Não foi possível abrir a janela de impressão.' };
      setTimeout(() => { win.print(); }, 400);
      return { success: true, filePath: 'Escolha "Salvar como PDF" na janela de impressão que abriu.' };
    },
    async 'exportar-pdf-encaminhamento'({ htmlContent }) {
      const win = abrirHtmlEmNovaAba(htmlContent);
      if (!win) return { success: false, message: 'Não foi possível abrir a janela de impressão.' };
      setTimeout(() => { win.print(); }, 400);
      return { success: true, filePath: 'Escolha "Salvar como PDF" na janela de impressão que abriu.' };
    },

    // NOTIFICAÇÕES (usa a API de notificação do próprio navegador)
    async 'mostrar-notificacao'({ titulo, mensagem }) {
      try {
        if (Notification.permission === 'granted') {
          new Notification(titulo || 'Sistema Clínico', { body: mensagem || '' });
        } else if (Notification.permission !== 'denied') {
          const perm = await Notification.requestPermission();
          if (perm === 'granted') new Notification(titulo || 'Sistema Clínico', { body: mensagem || '' });
        }
        return { success: true };
      } catch (e) { return { success: false, message: e.message }; }
    }
  };

  window.webApi = {
    async invoke(channel, ...args) {
      const handler = handlers[channel];
      if (!handler) {
        console.error(`[webApi] Canal não implementado: ${channel}`);
        throw new Error(`Recurso "${channel}" ainda não disponível na versão web.`);
      }
      return handler(...args);
    },
    on() { /* não usado atualmente pelo app */ }
  };
})();
