/**
 * @fileoverview OrcaSlicer filament sync + Camera Expand UI module for the FlashForge WebUI.
 *
 * Dynamically injects:
 * 1. An "Orca Sync" header button and modal dialog that reads live Material Station slots
 *    via /api/orca-sync/status and writes synced slots + MD5 checksum into OrcaSlicer.conf.
 * 2. A one-click "Expand / Fullscreen" button (and double-click shortcut + Esc to close)
 *    on the Camera panel so you can keep a compact dashboard and zoom in when needed.
 *
 * Kept completely isolated in its own feature file (zero edits to index.html or webui.css)
 * so future upstream merges from Parallel-7/FlashForgeUI-Electron stay conflict-free.
 */

import { apiRequest, onStatusUpdate } from '../core/Transport.js';
import { showToast } from '../shared/dom.js';
import { initializeLucideIcons } from '../shared/icons.js';
import { getCurrentContextId } from './context-switching.js';

interface OrcaSyncSlot {
  slotId: number;
  materialType: string;
  materialColor: string;
  isEmpty: boolean;
  suggestedPreset: string;
}

interface OrcaSyncStatusResponse {
  success: boolean;
  error?: string;
  machineName?: string;
  orcaRunning?: boolean;
  slots?: OrcaSyncSlot[];
  availablePresets?: string[];
}

interface OrcaSyncApplyResponse {
  success: boolean;
  error?: string;
  machineName?: string;
  md5?: string;
  relaunched?: boolean;
  orcaWasRunning?: boolean;
}

let initialized = false;
let currentStatus: OrcaSyncStatusResponse | null = null;
let cameraExpanded = false;
let cameraBackdrop: HTMLDivElement | null = null;

// HD Thumbnail & job stats cache keyed by jobName
interface HdThumbResponse {
  success: boolean;
  dataUrl?: string;
  width?: number;
  height?: number;
  estimatedWeight?: number;
  estimatedLength?: number;
}
let activeJobName = '';
let activeTotalLayers = 0;
let lastPrinterState = '';
let hdThumbJob = '';
let hdThumbDataUrl: string | null = null;
let hdThumbWeightGrams: number | null = null;
let hdThumbLengthMeters: number | null = null;
let hdThumbInFlight = false;
let hdThumbLastFetchMs = 0;
let hdThumbMissCount = 0;

function injectStyles(): void {
  if (document.getElementById('orca-sync-styles')) {
    return;
  }
  const style = document.createElement('style');
  style.id = 'orca-sync-styles';
  style.textContent = `
    .orca-sync-header-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(0, 150, 136, 0.22);
      color: var(--text-color, #e0e0e0);
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .orca-sync-header-btn:hover {
      background: rgba(0, 150, 136, 0.42);
      border-color: rgba(0, 188, 170, 0.65);
    }
    .orca-sync-header-btn svg {
      width: 14px;
      height: 14px;
    }
    #orca-sync-modal .modal-content {
      max-width: 620px;
      width: 94%;
    }
    .orca-sync-meta {
      font-size: 0.85rem;
      opacity: 0.82;
      margin-bottom: 12px;
      line-height: 1.4;
    }
    .orca-sync-warning {
      background: rgba(255, 193, 7, 0.14);
      border: 1px solid rgba(255, 193, 7, 0.45);
      border-radius: 6px;
      padding: 8px 10px;
      font-size: 0.82rem;
      margin-bottom: 12px;
    }
    .orca-sync-slots {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-bottom: 12px;
    }
    .orca-sync-slot-row {
      display: grid;
      grid-template-columns: 54px 98px 72px 1fr;
      align-items: center;
      gap: 10px;
      padding: 8px 10px;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    .orca-sync-slot-label {
      font-weight: 600;
      font-size: 0.85rem;
    }
    .orca-sync-color-cell {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-family: monospace;
      font-size: 0.8rem;
    }
    .orca-sync-swatch {
      width: 18px;
      height: 18px;
      border-radius: 4px;
      border: 1px solid rgba(255, 255, 255, 0.35);
      flex-shrink: 0;
    }
    .orca-sync-mat {
      font-weight: 600;
      font-size: 0.85rem;
    }
    .orca-sync-select {
      width: 100%;
      padding: 6px 8px;
      border-radius: 5px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: var(--bg-color, #121212);
      color: var(--text-color, #e0e0e0);
      font-size: 0.85rem;
    }
    .orca-sync-checkbox {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 0.84rem;
      opacity: 0.88;
      cursor: pointer;
    }
    .orca-sync-footer-actions {
      display: flex;
      justify-content: flex-end;
      flex-wrap: wrap;
      gap: 8px;
      width: 100%;
    }
    .orca-sync-primary-btn {
      background: #009688;
      color: #ffffff;
      border: none;
      border-radius: 6px;
      padding: 8px 14px;
      font-weight: 600;
      cursor: pointer;
    }
    .orca-sync-primary-btn:hover {
      background: #00796b;
    }
    .orca-sync-primary-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    /* Camera Expand / Fullscreen overlay */
    .orca-cam-expand-btn {
      margin-left: auto;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 5px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(255, 255, 255, 0.08);
      color: var(--text-color, #e0e0e0);
      font-size: 0.76rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease;
    }
    .orca-cam-expand-btn:hover {
      background: rgba(255, 255, 255, 0.18);
    }
    .orca-cam-expand-btn svg {
      width: 13px;
      height: 13px;
    }
    #camera-panel .panel-header {
      display: flex;
      align-items: center;
    }
    .orca-cam-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.82);
      z-index: 9998;
    }
    #camera-panel.orca-cam-expanded {
      position: fixed !important;
      inset: 24px !important;
      width: auto !important;
      height: auto !important;
      z-index: 9999 !important;
      margin: 0 !important;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.75) !important;
      border: 1px solid rgba(255, 255, 255, 0.22) !important;
    }
    #camera-panel.orca-cam-expanded .camera-panel-content {
      height: calc(100% - 46px) !important;
    }
    #camera-panel.orca-cam-expanded video-rtc,
    #camera-panel.orca-cam-expanded video,
    #camera-panel.orca-cam-expanded img {
      width: 100% !important;
      height: 100% !important;
      max-height: none !important;
      object-fit: contain !important;
    }
  `;
  document.head.appendChild(style);
}

function setCameraExpanded(expanded: boolean): void {
  const panel = document.getElementById('camera-panel');
  if (!panel) {
    return;
  }
  cameraExpanded = expanded;
  panel.classList.toggle('orca-cam-expanded', expanded);

  if (expanded) {
    if (!cameraBackdrop) {
      cameraBackdrop = document.createElement('div');
      cameraBackdrop.className = 'orca-cam-backdrop';
      cameraBackdrop.addEventListener('click', () => setCameraExpanded(false));
      document.body.appendChild(cameraBackdrop);
    }
  } else if (cameraBackdrop) {
    cameraBackdrop.remove();
    cameraBackdrop = null;
  }

  const btn = document.getElementById('orca-cam-expand-btn');
  if (btn) {
    btn.innerHTML = expanded
      ? '<i data-lucide="minimize-2" aria-hidden="true"></i><span>Close</span>'
      : '<i data-lucide="maximize-2" aria-hidden="true"></i><span>Expand</span>';
    btn.title = expanded ? 'Exit fullscreen camera (Esc)' : 'Expand camera view (or double-click video)';
    initializeLucideIcons();
  }
}

export function attachCameraExpandButton(): void {
  const panel = document.getElementById('camera-panel');
  if (!panel) {
    return;
  }
  const header = panel.querySelector('.panel-header');
  if (header && !document.getElementById('orca-cam-expand-btn')) {
    const btn = document.createElement('button');
    btn.id = 'orca-cam-expand-btn';
    btn.type = 'button';
    btn.className = 'orca-cam-expand-btn';
    btn.title = 'Expand camera view (or double-click video)';
    btn.innerHTML = '<i data-lucide="maximize-2" aria-hidden="true"></i><span>Expand</span>';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setCameraExpanded(!cameraExpanded);
    });
    header.appendChild(btn);
    initializeLucideIcons();
  }

  const container = document.getElementById('camera-container');
  if (container && container.dataset.orcaExpandBound !== '1') {
    container.dataset.orcaExpandBound = '1';
    container.addEventListener('dblclick', () => {
      setCameraExpanded(!cameraExpanded);
    });
  }
}

function injectButtonAndModal(): void {
  if (!document.getElementById('orca-sync-open-btn')) {
    const headerRight = document.querySelector('.header-right');
    const editToggle = document.getElementById('edit-mode-toggle');
    if (headerRight) {
      const btn = document.createElement('button');
      btn.id = 'orca-sync-open-btn';
      btn.type = 'button';
      btn.className = 'orca-sync-header-btn';
      btn.title = 'Sync live Material Station filaments to OrcaSlicer';
      btn.innerHTML = '<i data-lucide="refresh-cw" aria-hidden="true"></i><span>Orca Sync</span>';
      if (editToggle && editToggle.parentElement === headerRight) {
        headerRight.insertBefore(btn, editToggle);
      } else {
        headerRight.prepend(btn);
      }
      btn.addEventListener('click', () => {
        void openOrcaSyncModal();
      });
      initializeLucideIcons();
    }
  }

  if (!document.getElementById('orca-sync-modal')) {
    const modal = document.createElement('div');
    modal.id = 'orca-sync-modal';
    modal.className = 'modal hidden';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'orca-sync-modal-title');
    modal.innerHTML = `
      <div class="modal-content">
        <div class="modal-header">
          <h2 id="orca-sync-modal-title">Sync Filaments to OrcaSlicer</h2>
          <button id="orca-sync-close" class="close-btn" type="button" aria-label="Close">&times;</button>
        </div>
        <div class="modal-body">
          <div id="orca-sync-meta" class="orca-sync-meta">Loading live material station slots...</div>
          <div id="orca-sync-warning" class="orca-sync-warning hidden">
            OrcaSlicer is currently open. Use <strong>Sync &amp; Relaunch Orca</strong> so your synced slots are loaded immediately (saving any open project first).
          </div>
          <div id="orca-sync-slots" class="orca-sync-slots"></div>
          <label class="orca-sync-checkbox">
            <input type="checkbox" id="orca-sync-save-mapping" checked />
            <span>Remember material &rarr; preset mapping for future syncs</span>
          </label>
        </div>
        <div class="modal-footer">
          <div class="orca-sync-footer-actions">
            <button id="orca-sync-refresh" class="secondary-btn" type="button">Refresh</button>
            <button id="orca-sync-apply" class="secondary-btn" type="button">Sync Only</button>
            <button id="orca-sync-relaunch" class="orca-sync-primary-btn" type="button">Sync &amp; Relaunch Orca</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    document.getElementById('orca-sync-close')?.addEventListener('click', closeOrcaSyncModal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        closeOrcaSyncModal();
      }
    });
    document.getElementById('orca-sync-refresh')?.addEventListener('click', () => {
      void loadOrcaSyncStatus();
    });
    document.getElementById('orca-sync-apply')?.addEventListener('click', () => {
      void applyOrcaSync(false);
    });
    document.getElementById('orca-sync-relaunch')?.addEventListener('click', () => {
      void applyOrcaSync(true);
    });
  }
}

function closeOrcaSyncModal(): void {
  document.getElementById('orca-sync-modal')?.classList.add('hidden');
}

async function openOrcaSyncModal(): Promise<void> {
  injectButtonAndModal();
  document.getElementById('orca-sync-modal')?.classList.remove('hidden');
  await loadOrcaSyncStatus();
}

function setButtonsDisabled(disabled: boolean): void {
  for (const id of ['orca-sync-refresh', 'orca-sync-apply', 'orca-sync-relaunch']) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) {
      btn.disabled = disabled;
    }
  }
}

async function loadOrcaSyncStatus(): Promise<void> {
  const metaEl = document.getElementById('orca-sync-meta');
  const slotsEl = document.getElementById('orca-sync-slots');
  const warnEl = document.getElementById('orca-sync-warning');
  if (!metaEl || !slotsEl) {
    return;
  }

  metaEl.textContent = 'Reading live material station slots...';
  slotsEl.innerHTML = '';
  setButtonsDisabled(true);

  try {
    const contextId = getCurrentContextId();
    const query = contextId ? `?contextId=${encodeURIComponent(contextId)}` : '';
    const res = await apiRequest<OrcaSyncStatusResponse>(`/api/orca-sync/status${query}`);
    if (!res.success || !res.slots || !res.availablePresets) {
      metaEl.textContent = res.error || 'Could not load material station slots.';
      setButtonsDisabled(false);
      return;
    }

    currentStatus = res;
    metaEl.textContent = `Target OrcaSlicer machine: ${res.machineName ?? 'Creator 5'} | OrcaSlicer is ${res.orcaRunning ? 'OPEN' : 'closed'}`;
    if (warnEl) {
      warnEl.classList.toggle('hidden', !res.orcaRunning);
    }

    for (const slot of res.slots) {
      const row = document.createElement('div');
      row.className = 'orca-sync-slot-row';
      row.dataset.slotId = String(slot.slotId);

      const lbl = document.createElement('div');
      lbl.className = 'orca-sync-slot-label';
      lbl.textContent = `Slot ${slot.slotId}`;

      const colorCell = document.createElement('div');
      colorCell.className = 'orca-sync-color-cell';
      const swatch = document.createElement('span');
      swatch.className = 'orca-sync-swatch';
      swatch.style.backgroundColor = slot.materialColor;
      const hexSpan = document.createElement('span');
      hexSpan.textContent = slot.materialColor;
      colorCell.appendChild(swatch);
      colorCell.appendChild(hexSpan);

      const matEl = document.createElement('div');
      matEl.className = 'orca-sync-mat';
      matEl.textContent = slot.isEmpty ? '(Empty)' : slot.materialType;

      const select = document.createElement('select');
      select.className = 'orca-sync-select';
      select.dataset.slotIndex = String(slot.slotId - 1);
      for (const preset of res.availablePresets) {
        const opt = document.createElement('option');
        opt.value = preset;
        opt.textContent = preset;
        if (preset === slot.suggestedPreset) {
          opt.selected = true;
        }
        select.appendChild(opt);
      }

      row.appendChild(lbl);
      row.appendChild(colorCell);
      row.appendChild(matEl);
      row.appendChild(select);
      slotsEl.appendChild(row);
    }
  } catch (error) {
    metaEl.textContent = error instanceof Error ? error.message : 'Failed to load Orca sync status.';
  } finally {
    setButtonsDisabled(false);
  }
}

async function applyOrcaSync(relaunchOrca: boolean): Promise<void> {
  if (!currentStatus?.slots) {
    return;
  }

  const selects = document.querySelectorAll<HTMLSelectElement>('#orca-sync-slots .orca-sync-select');
  const slotsPayload = currentStatus.slots.map((slot, index) => ({
    slotId: slot.slotId,
    materialType: slot.materialType,
    color: slot.materialColor,
    isEmpty: slot.isEmpty,
    preset: selects[index]?.value || slot.suggestedPreset,
  }));

  const saveMapping = (document.getElementById('orca-sync-save-mapping') as HTMLInputElement | null)?.checked ?? true;
  setButtonsDisabled(true);

  try {
    const contextId = getCurrentContextId();
    const query = contextId ? `?contextId=${encodeURIComponent(contextId)}` : '';
    const res = await apiRequest<OrcaSyncApplyResponse>(`/api/orca-sync/sync${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slots: slotsPayload,
        saveMapping,
        relaunchOrca,
        machineName: currentStatus.machineName,
      }),
    });

    if (!res.success) {
      showToast(res.error || 'Failed to sync to OrcaSlicer', 'error');
      return;
    }

    const msg = res.relaunched
      ? `Synced 4 slots to ${res.machineName} and relaunched OrcaSlicer.`
      : `Synced 4 slots to ${res.machineName}${res.orcaWasRunning ? ' (restart OrcaSlicer to see changes)' : ''}.`;
    showToast(msg, 'success');
    closeOrcaSyncModal();
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Failed to sync to OrcaSlicer', 'error');
  } finally {
    setButtonsDisabled(false);
  }
}

function applyHdThumbnailToDom(): void {
  if (!activeJobName || hdThumbJob !== activeJobName) {
    return;
  }

  if (hdThumbDataUrl) {
    const previewContainer = document.querySelector<HTMLElement>('[data-component-id="model-preview"] .panel-content');
    const img = previewContainer?.querySelector<HTMLImageElement>('img');
    if (img && (img.dataset.orcaHd !== activeJobName || img.src !== hdThumbDataUrl)) {
      img.src = hdThumbDataUrl;
      img.dataset.orcaHd = activeJobName;
      img.style.objectFit = 'contain';
    }
  }

  if (hdThumbWeightGrams !== null) {
    const weightEl = document.getElementById('job-weight');
    if (weightEl) {
      const current = (weightEl.textContent || '').trim();
      const formatted = hdThumbWeightGrams < 100 ? `${hdThumbWeightGrams.toFixed(1)}g` : `${Math.round(hdThumbWeightGrams)}g`;
      if ((current === '--' || current === '' || weightEl.dataset.orcaFilled === activeJobName) && current !== formatted) {
        weightEl.textContent = formatted;
        weightEl.dataset.orcaFilled = activeJobName;
      }
    }
  }

  if (hdThumbLengthMeters !== null) {
    const lengthEl = document.getElementById('job-length');
    if (lengthEl) {
      const current = (lengthEl.textContent || '').trim();
      const formatted = `${hdThumbLengthMeters.toFixed(1)}m`;
      if ((current === '--' || current === '' || lengthEl.dataset.orcaFilled === activeJobName) && current !== formatted) {
        lengthEl.textContent = formatted;
        lengthEl.dataset.orcaFilled = activeJobName;
      }
    }
  }
}

function hasCachedOrcaMeta(): boolean {
  return Boolean(hdThumbDataUrl) || hdThumbWeightGrams !== null || hdThumbLengthMeters !== null;
}

async function ensureHdThumbnail(jobName: string, totalLayers: number, forceRefresh = false): Promise<void> {
  if (!jobName) {
    activeJobName = '';
    activeTotalLayers = 0;
    return;
  }

  const jobChanged = jobName !== activeJobName;
  activeJobName = jobName;
  activeTotalLayers = totalLayers;

  if (jobChanged || forceRefresh) {
    hdThumbJob = '';
    hdThumbDataUrl = null;
    hdThumbWeightGrams = null;
    hdThumbLengthMeters = null;
    hdThumbMissCount = 0;
    hdThumbLastFetchMs = 0;
  }

  if (hdThumbJob === jobName && hasCachedOrcaMeta()) {
    applyHdThumbnailToDom();
    return;
  }
  if (hdThumbInFlight) {
    return;
  }

  // On miss, allow up to 5 retries with a 5s cooldown in case Orca was still flushing or print just started
  const now = Date.now();
  if (hdThumbJob === jobName && !hasCachedOrcaMeta()) {
    if (hdThumbMissCount >= 5 || now - hdThumbLastFetchMs < 5000) {
      return;
    }
  }

  hdThumbInFlight = true;
  hdThumbLastFetchMs = now;
  try {
    const contextId = getCurrentContextId();
    const params = new URLSearchParams({ jobName });
    if (totalLayers > 0) {
      params.set('totalLayers', String(totalLayers));
    }
    if (contextId) {
      params.set('contextId', contextId);
    }
    const res = await apiRequest<HdThumbResponse>(`/api/orca-sync/hd-thumbnail?${params.toString()}`);
    hdThumbJob = jobName;
    if (res.success && (res.dataUrl || typeof res.estimatedWeight === 'number' || typeof res.estimatedLength === 'number')) {
      hdThumbDataUrl = res.dataUrl ?? null;
      hdThumbWeightGrams = typeof res.estimatedWeight === 'number' ? res.estimatedWeight : null;
      hdThumbLengthMeters = typeof res.estimatedLength === 'number' ? res.estimatedLength : null;
      hdThumbMissCount = 0;
      applyHdThumbnailToDom();
    } else {
      hdThumbDataUrl = null;
      hdThumbWeightGrams = null;
      hdThumbLengthMeters = null;
      hdThumbMissCount += 1;
    }
  } catch {
    hdThumbJob = jobName;
    hdThumbDataUrl = null;
    hdThumbWeightGrams = null;
    hdThumbLengthMeters = null;
    hdThumbMissCount += 1;
  } finally {
    hdThumbInFlight = false;
  }
}

export function setupOrcaSyncHandlers(): void {
  if (initialized) {
    return;
  }
  initialized = true;
  injectStyles();
  injectButtonAndModal();
  attachCameraExpandButton();

  onStatusUpdate((status) => {
    const job = (status.jobName || '').trim();
    const layers = typeof status.totalLayers === 'number' ? status.totalLayers : 0;
    const stateStr = (status.printerState || '').toLowerCase();
    const startedNewPrint =
      (stateStr === 'printing' || stateStr === 'preparing') &&
      lastPrinterState !== '' &&
      lastPrinterState !== 'printing' &&
      lastPrinterState !== 'preparing' &&
      lastPrinterState !== 'paused';
    lastPrinterState = stateStr;

    if (job) {
      void ensureHdThumbnail(job, layers, startedNewPrint);
    } else {
      activeJobName = '';
      activeTotalLayers = 0;
    }
  });

  // Re-attach Camera Expand button and keep HD preview + Job Details weight/length applied whenever panels re-render
  const observer = new MutationObserver(() => {
    attachCameraExpandButton();
    if (activeJobName && hdThumbJob === activeJobName && hasCachedOrcaMeta()) {
      applyHdThumbnailToDom();
    } else if (!activeJobName) {
      const currentJobEl = document.getElementById('current-job');
      const domJob = currentJobEl?.textContent?.trim() || '';
      if (domJob && domJob !== 'No active job' && domJob !== '--') {
        void ensureHdThumbnail(domJob, activeTotalLayers);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && cameraExpanded) {
      setCameraExpanded(false);
    }
  });
}
