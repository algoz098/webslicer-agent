/**
 * Rotas da micro-interface de monitoramento de cameras e deteccao de espagueti
 */

import { Router } from 'express'
import {
    getPrinterByHost,
    getPrinterSnapshot,
    isSnapshotValid,
} from '../../services/printer-manager.js'
import { capturePrinterSnapshot } from '../../services/camera-service.js'
import { spaghettiDetector } from '../../services/spaghetti-detector.js'

function renderMonitorHtml() {
    return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>WebSlicer Agent • Monitor de Detecção</title>
  <style>
    :root {
      --bg: #141518;
      --surface: #1e2025;
      --surface-2: #262930;
      --border: #32363f;
      --text: #f3f4f6;
      --muted: #9ca3af;
      --accent: #e07b34;
      --ok: #22c55e;
      --warn: #f59e0b;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      padding: 18px;
    }
    .container { max-width: 1240px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 18px;
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--ok); }
    .dot.off { background: var(--muted); }
    .title { font-size: 17px; font-weight: 700; margin: 0; }
    .subtitle { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; }
    button {
      border: 1px solid var(--border); background: var(--surface-2); color: var(--text);
      padding: 8px 12px; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer;
    }
    button:hover { filter: brightness(1.12); }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }

    .threshold-panel {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px;
      display: grid; grid-template-columns: 1.4fr 1fr; gap: 18px; align-items: center;
    }
    @media (max-width: 820px) { .threshold-panel { grid-template-columns: 1fr; } }
    .threshold-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
    .threshold-label { font-size: 13px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .threshold-value { font-size: 28px; font-weight: 800; color: var(--accent); }
    .slider-row { display: flex; align-items: center; gap: 12px; }
    input[type="range"] { flex: 1; accent-color: var(--accent); cursor: pointer; }
    input[type="number"] {
      width: 72px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text);
      border-radius: 8px; padding: 6px 8px; font-size: 14px; font-weight: 600; text-align: center;
    }
    .controls-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .ctrl-box {
      background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px;
      display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px;
    }
    .ctrl-box select, .ctrl-box input[type="checkbox"] { accent-color: var(--accent); }
    .ctrl-box select {
      background: var(--surface); border: 1px solid var(--border); color: var(--text);
      border-radius: 6px; padding: 4px 6px; font-size: 12px;
    }

    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(310px, 1fr)); gap: 14px; }
    .card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden;
      display: flex; flex-direction: column; transition: border-color 0.2s;
    }
    .card.alert { border-color: var(--danger); box-shadow: 0 0 0 1px rgba(239, 68, 68, 0.35); }
    .cam-wrap { position: relative; aspect-ratio: 16 / 10; background: #0d0e11; display: flex; align-items: center; justify-content: center; overflow: hidden; }
    .cam-wrap img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .cam-placeholder { font-size: 12px; color: var(--muted); text-align: center; padding: 12px; }
    .badge {
      position: absolute; top: 10px; left: 10px; padding: 4px 9px; border-radius: 999px;
      font-size: 11px; font-weight: 700; letter-spacing: 0.03em; background: rgba(20, 21, 24, 0.86);
      border: 1px solid var(--border);
    }
    .badge.ok { color: var(--ok); border-color: rgba(34, 197, 94, 0.45); }
    .badge.warn { color: var(--warn); border-color: rgba(245, 158, 11, 0.45); }
    .badge.danger { color: #fff; background: var(--danger); border-color: var(--danger); }
    .badge.off { color: var(--muted); }

    .card-body { padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
    .card-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
    .printer-name { font-size: 15px; font-weight: 700; }
    .printer-meta { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .score-num { font-size: 22px; font-weight: 800; font-variant-numeric: tabular-nums; }
    .score-num.ok { color: var(--ok); }
    .score-num.warn { color: var(--warn); }
    .score-num.danger { color: var(--danger); }

    .meter {
      position: relative; height: 10px; border-radius: 999px; background: var(--surface-2); overflow: visible;
      border: 1px solid var(--border);
    }
    .meter-fill { height: 100%; border-radius: 999px; transition: width 0.25s ease, background-color 0.2s; }
    .meter-threshold {
      position: absolute; top: -4px; bottom: -4px; width: 2px; background: #fff;
      box-shadow: 0 0 6px rgba(255,255,255,0.65); pointer-events: none;
    }
    .card-foot { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); }

    .alerts-panel {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 18px;
    }
    .alerts-panel h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 10px; }
    .alert-list { display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
    .alert-row {
      display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px;
      padding: 8px 10px; border-radius: 8px; background: var(--surface-2); border: 1px solid var(--border);
    }

    .filaments-panel {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 18px;
    }
    .filaments-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
    .filaments-head h2 { margin: 0; font-size: 15px; }
    .filaments-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 12px; }
    .fil-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
    .fil-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .fil-sys-badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); text-transform: uppercase; }
    .fil-slot-row { display: grid; grid-template-columns: auto 34px 1fr auto; gap: 8px; align-items: center; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 6px 8px; }
    .fil-slot-label { font-size: 12px; font-weight: 600; min-width: 72px; }
    .fil-slot-label small { display: block; font-weight: 400; color: var(--muted); font-size: 10px; }
    .fil-color-input { width: 32px; height: 28px; padding: 0; border: 1px solid var(--border); border-radius: 6px; background: transparent; cursor: pointer; }
    .fil-mat-wrap { display: flex; gap: 4px; align-items: center; }
    .fil-mat-select, .fil-mat-custom { background: var(--surface-2); border: 1px solid var(--border); color: var(--text); border-radius: 6px; padding: 5px 6px; font-size: 12px; width: 100%; }
    .fil-save-btn { padding: 5px 10px; font-size: 12px; }
    .fil-msg { font-size: 12px; color: var(--ok); margin-top: 2px; }
    .fil-msg.err { color: var(--danger); }

    .empty { font-size: 13px; color: var(--muted); }
  </style>
</head>
<body>
  <div class="container">
    <header class="header">
      <div class="brand">
        <span id="statusDot" class="dot"></span>
        <div>
          <h1 class="title">WebSlicer Agent • Monitor de Detecção de Espagueti</h1>
          <div id="modelInfo" class="subtitle">Carregando modelo ONNX...</div>
        </div>
      </div>
      <div class="actions">
        <button id="toggleEnabledBtn" type="button">Pausar</button>
        <button id="scanNowBtn" type="button" class="primary">Detectar Agora</button>
        <button id="testAlertBtn" type="button">Testar Alerta macOS</button>
      </div>
    </header>

    <section class="threshold-panel">
      <div>
        <div class="threshold-head">
          <span class="threshold-label">Quadro de Threshold (Disparo de Alerta)</span>
          <span id="thresholdReadout" class="threshold-value">50%</span>
        </div>
        <div class="slider-row">
          <input id="thresholdSlider" type="range" min="1" max="99" step="1" value="50" />
          <input id="thresholdInput" type="number" min="1" max="99" step="1" value="50" />
        </div>
        <div class="subtitle" style="margin-top:8px">
          A barra branca em cada câmera marca o ponto de corte atual. Valores acima disparam alerta no macOS.
        </div>
      </div>

      <div class="controls-grid">
        <label class="ctrl-box">
          <span>Só imprimindo</span>
          <input id="onlyPrintingChk" type="checkbox" />
        </label>
        <label class="ctrl-box">
          <span>Intervalo</span>
          <select id="intervalSelect">
            <option value="2000">2s</option>
            <option value="5000">5s</option>
            <option value="10000">10s</option>
            <option value="15000">15s</option>
            <option value="30000">30s</option>
          </select>
        </label>
        <label class="ctrl-box">
          <span>Confirmações</span>
          <select id="consecutiveSelect">
            <option value="1">1 frame</option>
            <option value="2">2 frames</option>
            <option value="3">3 frames</option>
            <option value="5">5 frames</option>
          </select>
        </label>
        <div class="ctrl-box">
          <span>Memória processo</span>
          <strong id="memoryReadout">-- MB</strong>
        </div>
      </div>
    </section>

    <section id="cameraGrid" class="grid"></section>


    <section id="filaments" class="filaments-panel">
      <div class="filaments-head">
        <div>
          <h2>Filamentos das Impressoras (AMS / CFS / ACE / Externo)</h2>
          <div class="subtitle">Modifique cor e tipo de material de cada slot ou carretel externo.</div>
        </div>
        <button id="refreshFilamentsBtn" type="button">Atualizar Filamentos</button>
      </div>
      <div id="filamentsGrid" class="filaments-grid">
        <div class="empty">Carregando filamentos...</div>
      </div>
    </section>

    <section class="alerts-panel">
      <h2>Alertas recentes</h2>
      <div id="alertList" class="alert-list">
        <div class="empty">Nenhum alerta disparado ainda.</div>
      </div>
    </section>
  </div>

  <script>
    const state = { data: null, snapshotTick: 0 };

    const els = {
      statusDot: document.getElementById('statusDot'),
      modelInfo: document.getElementById('modelInfo'),
      toggleEnabledBtn: document.getElementById('toggleEnabledBtn'),
      scanNowBtn: document.getElementById('scanNowBtn'),
      testAlertBtn: document.getElementById('testAlertBtn'),
      thresholdReadout: document.getElementById('thresholdReadout'),
      thresholdSlider: document.getElementById('thresholdSlider'),
      thresholdInput: document.getElementById('thresholdInput'),
      onlyPrintingChk: document.getElementById('onlyPrintingChk'),
      intervalSelect: document.getElementById('intervalSelect'),
      consecutiveSelect: document.getElementById('consecutiveSelect'),
      memoryReadout: document.getElementById('memoryReadout'),
      cameraGrid: document.getElementById('cameraGrid'),
      alertList: document.getElementById('alertList'),
    };

    function escapeHtml(text) {
      return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    async function postJson(url, body) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      return res.json();
    }

    function formatTime(iso) {
      if (!iso) return '--:--:--';
      try { return new Date(iso).toLocaleTimeString('pt-BR'); } catch { return iso; }
    }

    function render(data) {
      state.data = data;
      const cfg = data.config;
      const model = data.model;

      els.statusDot.className = 'dot' + (cfg.enabled ? '' : ' off');
      els.toggleEnabledBtn.textContent = cfg.enabled ? 'Pausar Monitor' : 'Ativar Monitor';
      els.modelInfo.textContent = model.loaded
        ? \`Modelo: \${model.name} (\${model.architecture}) • Plataforma: \${data.platform}\`
        : \`Erro no modelo: \${model.error || 'não carregado'}\`;

      if (document.activeElement !== els.thresholdSlider && document.activeElement !== els.thresholdInput) {
        els.thresholdSlider.value = cfg.thresholdPct;
        els.thresholdInput.value = cfg.thresholdPct;
      }
      els.thresholdReadout.textContent = \`\${cfg.thresholdPct}%\`;
      els.onlyPrintingChk.checked = Boolean(cfg.onlyWhenPrinting);
      els.intervalSelect.value = String(cfg.intervalMs);
      els.consecutiveSelect.value = String(cfg.consecutiveRequired);
      els.memoryReadout.textContent = \`\${data.memoryMb} MB\`;

      const printers = data.printers || [];
      if (printers.length === 0) {
        els.cameraGrid.innerHTML = '<div class="empty">Nenhuma impressora carregada no momento.</div>';
      } else {
        els.cameraGrid.innerHTML = printers.map((p) => {
          const pct = Number(p.percentage || 0);
          const isAlert = Boolean(p.detected);
          const isWarn = !isAlert && pct >= cfg.thresholdPct * 0.7;
          const levelClass = !p.online ? 'off' : (isAlert ? 'danger' : (isWarn ? 'warn' : 'ok'));
          const badgeText = !p.online
            ? 'OFFLINE'
            : (p.error
              ? p.error.toUpperCase()
              : (isAlert ? 'ESPAGUETI DETECTADO' : (p.overThreshold ? 'CONFIRMANDO...' : 'OK')));

          const barColor = isAlert ? 'var(--danger)' : (isWarn ? 'var(--warn)' : 'var(--ok)');
          const snapUrl = \`/monitor/snapshot?host=\${encodeURIComponent(p.host)}&t=\${state.snapshotTick}\`;
          const camContent = p.online && p.cameraEnabled
            ? \`<img src="\${snapUrl}" alt="\${escapeHtml(p.name)}" onerror="this.style.display='none';this.nextElementSibling.style.display='block';" /><div class="cam-placeholder" style="display:none">Sem frame de câmera disponível</div>\`
            : \`<div class="cam-placeholder">\${p.online ? 'Câmera desabilitada' : 'Impressora desconectada'}</div>\`;

          return \`
            <article class="card \${isAlert ? 'alert' : ''}">
              <div class="cam-wrap">
                \${camContent}
                <span class="badge \${levelClass}">\${escapeHtml(badgeText)}</span>
              </div>
              <div class="card-body">
                <div class="card-top">
                  <div>
                    <div class="printer-name">\${escapeHtml(p.name)}</div>
                    <div class="printer-meta">\${escapeHtml(p.model)} • \${escapeHtml(p.host)} • \${escapeHtml(p.status)}</div>
                  </div>
                  <div class="score-num \${levelClass}">\${pct.toFixed(1)}%</div>
                </div>
                <div class="meter" title="Threshold: \${cfg.thresholdPct}%">
                  <div class="meter-fill" style="width:\${Math.min(100, Math.max(0, pct))}%;background:\${barColor};"></div>
                  <div class="meter-threshold" style="left:\${cfg.thresholdPct}%;"></div>
                </div>
                <div class="card-foot">
                  <span>Threshold: \${cfg.thresholdPct}% (\${p.consecutiveDetections || 0}/\${cfg.consecutiveRequired})</span>
                  <span>\${p.lastInferenceMs != null ? p.lastInferenceMs + ' ms' : '--'} • \${formatTime(p.lastCheckedAt)}</span>
                </div>
              </div>
            </article>
          \`;
        }).join('');
      }

      const alerts = data.recentAlerts || [];
      if (alerts.length === 0) {
        els.alertList.innerHTML = '<div class="empty">Nenhum alerta disparado ainda.</div>';
      } else {
        els.alertList.innerHTML = alerts.map((a) => \`
          <div class="alert-row">
            <div><strong>\${escapeHtml(a.printerName)}</strong> — \${Number(a.percentage).toFixed(1)}% (threshold \${a.thresholdPct}%)</div>
            <div>\${a.notificationSent ? 'Alerta macOS enviado' : ('Falha/Ignorado: ' + escapeHtml(a.notificationError || 'N/A'))} • \${formatTime(a.timestamp)}</div>
          </div>
        \`).join('');
      }
    }

    async function refreshState(refreshSnapshots = true) {
      if (refreshSnapshots) state.snapshotTick = Date.now();
      try {
        const res = await fetch('/monitor/state');
        const data = await res.json();
        render(data);
      } catch (err) {
        console.error('Erro ao buscar estado do monitor:', err);
      }
    }

    let thresholdTimer = null;
    function applyThreshold(val) {
      const clamped = Math.min(99, Math.max(1, Number(val) || 50));
      els.thresholdSlider.value = clamped;
      els.thresholdInput.value = clamped;
      els.thresholdReadout.textContent = \`\${clamped}%\`;
      clearTimeout(thresholdTimer);
      thresholdTimer = setTimeout(async () => {
        await postJson('/monitor/config', { thresholdPct: clamped });
        await refreshState(false);
      }, 180);
    }

    els.thresholdSlider.addEventListener('input', (e) => applyThreshold(e.target.value));
    els.thresholdInput.addEventListener('change', (e) => applyThreshold(e.target.value));

    els.onlyPrintingChk.addEventListener('change', async (e) => {
      await postJson('/monitor/config', { onlyWhenPrinting: e.target.checked });
      await refreshState(false);
    });
    els.intervalSelect.addEventListener('change', async (e) => {
      await postJson('/monitor/config', { intervalMs: Number(e.target.value) });
      await refreshState(false);
    });
    els.consecutiveSelect.addEventListener('change', async (e) => {
      await postJson('/monitor/config', { consecutiveRequired: Number(e.target.value) });
      await refreshState(false);
    });

    els.toggleEnabledBtn.addEventListener('click', async () => {
      const currentlyEnabled = state.data?.config?.enabled ?? true;
      await postJson('/monitor/config', { enabled: !currentlyEnabled });
      await refreshState(false);
    });

    els.scanNowBtn.addEventListener('click', async () => {
      els.scanNowBtn.disabled = true;
      try {
        const data = await postJson('/monitor/scan-now');
        state.snapshotTick = Date.now();
        render(data);
      } finally {
        els.scanNowBtn.disabled = false;
      }
    });

    els.testAlertBtn.addEventListener('click', async () => {
      els.testAlertBtn.disabled = true;
      try {
        await postJson('/monitor/test-alert');
        await refreshState(false);
      } finally {
        els.testAlertBtn.disabled = false;
      }
    });


    const FILAMENT_MATERIALS = ['PLA', 'PLA-CF', 'PETG', 'PETG-CF', 'ABS', 'ASA', 'TPU', 'PA', 'PA-CF', 'PA6-CF', 'PA12-CF', 'PC', 'PVA', 'HIPS', 'PEEK', 'PET-CF'];
    const filamentsGridEl = document.getElementById('filamentsGrid');
    const refreshFilamentsBtn = document.getElementById('refreshFilamentsBtn');

    function renderFilaments(printers) {
      if (!filamentsGridEl) return;
      if (filamentsGridEl.contains(document.activeElement)) return;
      const list = Array.isArray(printers) ? printers : [];
      if (list.length === 0) {
        filamentsGridEl.innerHTML = '<div class="empty">Nenhuma impressora carregada no momento.</div>';
        return;
      }
      filamentsGridEl.innerHTML = list.map((p) => {
        const slots = Array.isArray(p.slots) ? p.slots : [];
        const sysLabel = p.system === 'ams' ? 'AMS' : p.system === 'cfs' ? 'CFS' : p.system === 'ace' ? 'ACE' : 'EXTERNO';
        const rowsHtml = slots.map((s) => {
          const mat = (s.material || 'PLA').toUpperCase();
          const inList = FILAMENT_MATERIALS.includes(mat);
          const opts = (inList ? FILAMENT_MATERIALS : [mat, ...FILAMENT_MATERIALS]).map((m) =>
            \`<option value="\${escapeHtml(m)}" \${m === mat ? 'selected' : ''}>\${escapeHtml(m)}</option>\`
          ).join('');
          const rowKey = \`\${escapeHtml(p.host || p.id)}_\${s.slotIndex}\`;
          return \`
            <div class="fil-slot-row" data-host="\${escapeHtml(p.host || '')}" data-id="\${escapeHtml(p.id ?? '')}" data-type="\${escapeHtml(p.type || '')}" data-slot="\${s.slotIndex}">
              <div class="fil-slot-label">
                \${escapeHtml(s.slotCode || (s.isExternal ? 'EXT' : 'S' + (s.slotIndex + 1)))}
                <small>\${s.isExternal ? 'Externo' : (s.source === 'hardware' ? 'Hardware' : 'Local')}</small>
              </div>
              <input type="color" class="fil-color-input" value="\${escapeHtml(s.color || '#888888')}" aria-label="Cor \${escapeHtml(s.slotCode)}" />
              <div class="fil-mat-wrap">
                <select class="fil-mat-select" aria-label="Material \${escapeHtml(s.slotCode)}">
                  \${opts}
                  <option value="__CUSTOM__">Outro...</option>
                </select>
                <input type="text" class="fil-mat-custom" placeholder="Tipo" style="display:none" />
              </div>
              <button type="button" class="primary fil-save-btn" data-row="\${rowKey}">Salvar</button>
            </div>
          \`;
        }).join('');

        return \`
          <article class="fil-card">
            <div class="fil-card-head">
              <div>
                <div class="printer-name">\${escapeHtml(p.name || p.host)}</div>
                <div class="printer-meta">\${escapeHtml(p.model || p.type)} • \${escapeHtml(p.host)}</div>
              </div>
              <span class="fil-sys-badge">\${sysLabel}</span>
            </div>
            \${rowsHtml}
            <div class="fil-msg" style="display:none"></div>
          </article>
        \`;
      }).join('');
    }

    async function refreshFilaments() {
      try {
        const res = await fetch('/printers/filaments');
        if (!res.ok) return;
        const data = await res.json();
        renderFilaments(data.printers || []);
      } catch (err) {
        console.error('Erro ao buscar filamentos:', err);
      }
    }

    if (filamentsGridEl) {
      filamentsGridEl.addEventListener('change', (e) => {
        const sel = e.target;
        if (sel && sel.classList && sel.classList.contains('fil-mat-select')) {
          const customInput = sel.parentElement?.querySelector('.fil-mat-custom');
          if (customInput) {
            customInput.style.display = sel.value === '__CUSTOM__' ? 'block' : 'none';
            if (sel.value === '__CUSTOM__') customInput.focus();
          }
        }
      });

      filamentsGridEl.addEventListener('click', async (e) => {
        const btn = e.target?.closest?.('.fil-save-btn');
        if (!btn) return;
        const row = btn.closest('.fil-slot-row');
        const card = btn.closest('.fil-card');
        const msgEl = card?.querySelector('.fil-msg');
        const colorInput = row.querySelector('.fil-color-input');
        const matSelect = row.querySelector('.fil-mat-select');
        const matCustom = row.querySelector('.fil-mat-custom');
        const materialType = matSelect.value === '__CUSTOM__' ? (matCustom.value || '').trim() : matSelect.value;
        if (!materialType) return;

        btn.disabled = true;
        if (msgEl) { msgEl.style.display = 'none'; msgEl.className = 'fil-msg'; }
        try {
          const res = await postJson('/printers/filaments', {
            printer: {
              id: row.dataset.id ? Number(row.dataset.id) : undefined,
              host: row.dataset.host,
              type: row.dataset.type,
            },
            slotIndex: Number(row.dataset.slot),
            color: colorInput.value,
            materialType,
          });
          if (!res.ok) throw new Error(res.error || 'Falha ao salvar filamento');
          if (msgEl) {
            msgEl.textContent = \`Slot atualizado (\${res.mode === 'hardware' ? 'hardware' : 'local'})\`;
            msgEl.style.display = 'block';
          }
          await refreshFilaments();
        } catch (err) {
          if (msgEl) {
            msgEl.textContent = err?.message || 'Erro ao salvar';
            msgEl.className = 'fil-msg err';
            msgEl.style.display = 'block';
          }
        } finally {
          btn.disabled = false;
        }
      });
    }

    if (refreshFilamentsBtn) {
      refreshFilamentsBtn.addEventListener('click', () => refreshFilaments());
    }

    refreshFilaments();
    refreshState(true);
    setInterval(() => { refreshState(true); refreshFilaments(); }, 5000);
  </script>
</body>
</html>`
}

export function createMonitorRouter(detector = spaghettiDetector) {
    const router = Router()

    router.get('/', (_req, res) => {
        res.status(200).type('html').send(renderMonitorHtml())
    })

    router.get('/state', (_req, res) => {
        res.json(detector.getState())
    })

    router.post('/config', (req, res) => {
        const config = detector.updateConfig(req.body || {})
        res.json({ ok: true, config })
    })

    router.post('/scan-now', async (_req, res) => {
        const state = await detector.runDetectionCycle({ force: true })
        res.json(state)
    })

    router.post('/test-alert', async (req, res) => {
        const result = await detector.triggerTestAlert(req.body?.host || null)
        res.json({ ok: result.sent, result })
    })

    router.get('/snapshot', async (req, res) => {
        const { host } = req.query
        if (!host) {
            return res.status(400).json({ error: 'host is required' })
        }

        const printer = getPrinterByHost(String(host))
        if (!printer) {
            return res.status(404).json({ error: 'Printer not found' })
        }

        const cached = getPrinterSnapshot(printer)
        if (cached && isSnapshotValid(cached) && Buffer.isBuffer(cached.data)) {
            res.setHeader('Content-Type', 'image/jpeg')
            res.setHeader('Cache-Control', 'no-store')
            return res.send(cached.data)
        }

        try {
            const captured = await capturePrinterSnapshot(printer)
            if (Buffer.isBuffer(captured?.data)) {
                res.setHeader('Content-Type', captured.contentType || 'image/jpeg')
                res.setHeader('Cache-Control', 'no-store')
                return res.send(captured.data)
            }
            return res.status(503).json({ error: 'Snapshot unavailable' })
        } catch (err) {
            return res.status(err?.statusCode || 503).json({ error: err?.message || 'Snapshot unavailable' })
        }
    })

    return router
}

export default createMonitorRouter
