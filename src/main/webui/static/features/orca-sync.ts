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
import { hydrateLucideIcons } from '../shared/icons.js';
import { getCurrentContextId } from './context-switching.js';
import { sendPrinterCommand } from './job-control.js';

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
  materialMapping?: Record<string, string>;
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
  estimatedTimeText?: string;
  plateType?: string;
}
let activeJobName = '';
let activeTotalLayers = 0;
let lastPrinterState = '';
let hdThumbJob = '';
let hdThumbDataUrl: string | null = null;
let hdThumbWeightGrams: number | null = null;
let hdThumbLengthMeters: number | null = null;
let hdThumbTotalTimeText: string | null = null;
let hdThumbPlateType: string | null = null;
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
      grid-template-columns: 52px 92px 64px 1fr auto;
      align-items: center;
      gap: 8px;
      padding: 7px 10px;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    .orca-sync-all-btn {
      padding: 4px 8px;
      border-radius: 5px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(255, 255, 255, 0.07);
      color: var(--text-color, #e0e0e0);
      font-size: 0.74rem;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .orca-sync-all-btn:hover {
      background: rgba(0, 150, 136, 0.32);
      border-color: rgba(0, 188, 170, 0.6);
    }
    .orca-sync-defaults {
      margin-top: 10px;
      margin-bottom: 10px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.03);
      padding: 8px 10px;
    }
    .orca-sync-defaults summary {
      cursor: pointer;
      font-size: 0.84rem;
      font-weight: 600;
      user-select: none;
    }
    .orca-sync-defaults-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-top: 8px;
      max-height: 185px;
      overflow-y: auto;
      padding-right: 4px;
    }
    .orca-sync-default-row {
      display: grid;
      grid-template-columns: 78px 1fr;
      align-items: center;
      gap: 8px;
    }
    .orca-sync-default-label {
      font-size: 0.8rem;
      font-weight: 600;
      opacity: 0.9;
    }
    .orca-sync-defaults-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 8px;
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

    /* Header Printer Status Pill */
    .header-printer-status {
      display: inline-flex;
      align-items: center;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 700;
      letter-spacing: 0.02em;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(255, 255, 255, 0.08);
      color: var(--text-color, #e0e0e0);
      white-space: nowrap;
    }
    .header-printer-status[data-state="ready"],
    .header-printer-status[data-state="completed"] {
      background: rgba(0, 200, 83, 0.16);
      border-color: rgba(0, 230, 118, 0.5);
      color: #69f0ae;
    }
    .header-printer-status[data-state="printing"] {
      background: rgba(0, 188, 212, 0.18);
      border-color: rgba(0, 229, 255, 0.55);
      color: #4dd0e1;
    }
    .header-printer-status[data-state="paused"],
    .header-printer-status[data-state="heating"],
    .header-printer-status[data-state="calibrating"],
    .header-printer-status[data-state="preparing"],
    .header-printer-status[data-state="busy"] {
      background: rgba(255, 179, 0, 0.18);
      border-color: rgba(255, 202, 40, 0.55);
      color: #ffd54f;
    }
    .header-printer-status[data-state="error"],
    .header-printer-status[data-state="cancelled"] {
      background: rgba(229, 57, 53, 0.2);
      border-color: rgba(239, 83, 80, 0.6);
      color: #ff8a80;
    }

    /* Merged Toolheads & Bed Card */
    .c5-merged-row {
      display: grid !important;
      grid-template-columns: minmax(110px, 1fr) auto auto;
      align-items: center !important;
      gap: 8px !important;
      padding: 4px 0;
    }
    .c5-slot-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.12);
      background: rgba(255, 255, 255, 0.04);
      color: var(--text-color, #e0e0e0);
      font-size: 0.82rem;
      cursor: pointer;
      text-align: left;
      transition: background 0.15s ease, border-color 0.15s ease;
      min-width: 0;
    }
    .c5-slot-pill:hover {
      background: rgba(255, 255, 255, 0.1);
      border-color: rgba(255, 255, 255, 0.28);
    }
    .c5-slot-pill.active {
      border-color: var(--accent-color, #268bd2);
      background: rgba(38, 139, 210, 0.16);
      box-shadow: 0 0 0 1px rgba(38, 139, 210, 0.35);
    }
    .c5-slot-pill .ms-card-swatch {
      width: 14px !important;
      height: 14px !important;
      border-radius: 50% !important;
      flex-shrink: 0;
      border: 1px solid rgba(255, 255, 255, 0.35);
    }
    .c5-tool-label {
      font-weight: 700;
      font-size: 0.8rem;
      opacity: 0.92;
      flex-shrink: 0;
    }
    .c5-slot-pill .ms-card-slot-material {
      font-size: 0.78rem;
      opacity: 0.85;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .c5-tool-reading {
      font-family: monospace;
      font-size: 0.84rem;
      white-space: nowrap;
      text-align: right;
    }
    .c5-bed-row {
      margin-top: 6px;
      padding-top: 8px;
      border-top: 1px solid rgba(255, 255, 255, 0.1);
      align-items: center !important;
    }
    .c5-bed-info {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .c5-plate-badge {
      display: inline-block;
      align-self: flex-start;
      font-size: 0.72rem;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 4px;
      background: rgba(255, 255, 255, 0.08);
      border: 1px solid rgba(255, 255, 255, 0.14);
      opacity: 0.88;
    }

    /* Job Progress Timers Row */
    .progress-timers-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      margin-top: 2px;
    }
    .progress-timer-cell {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 5px 8px;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.07);
      font-size: 0.84rem;
    }
    .progress-timer-label {
      opacity: 0.75;
    }
    .progress-timer-value {
      font-family: monospace;
      font-weight: 700;
    }

    /* Model Info Card */
    .model-info-content {
      display: flex !important;
      flex-direction: column !important;
      gap: 6px !important;
      min-height: 0 !important;
      overflow: hidden !important;
    }
    .model-info-name {
      flex-shrink: 0;
      font-size: 0.82rem;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      padding: 4px 8px;
      border-radius: 5px;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.07);
      max-width: none !important;
      text-align: left !important;
    }
    .model-info-image {
      flex: 1 1 0;
      min-height: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .model-info-image img {
      max-width: 100%;
      max-height: 100%;
      width: auto !important;
      height: auto !important;
      object-fit: contain;
      transform: scale(1.35);
    }
    .model-info-stats {
      flex-shrink: 0;
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
      padding-top: 5px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
    }
    .model-stat-item {
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 4px 6px;
      border-radius: 5px;
      background: rgba(255, 255, 255, 0.04);
    }
    .model-stat-label {
      font-size: 0.7rem;
      opacity: 0.72;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .model-stat-value {
      font-size: 0.85rem;
      font-weight: 700;
      font-family: monospace;
      margin-top: 1px;
    }

    /* Danger red styling for Pause & Cancel Print buttons */
    #btn-pause:not(:disabled),
    #btn-cancel:not(:disabled) {
      background: #c62828 !important;
      border-color: #ef5350 !important;
      color: #ffffff !important;
    }
    #btn-pause:not(:disabled):hover,
    #btn-cancel:not(:disabled):hover {
      background: #e53935 !important;
      border-color: #ff8a80 !important;
    }
    #btn-pause:not(:disabled):active,
    #btn-cancel:not(:disabled):active {
      background: #b71c1c !important;
    }
    #orca-confirm-modal .modal-content {
      max-width: 440px;
      width: 92%;
    }
    .orca-confirm-body {
      font-size: 0.92rem;
      line-height: 1.5;
      margin-bottom: 6px;
    }
    .orca-confirm-job {
      margin-top: 8px;
      padding: 6px 10px;
      border-radius: 5px;
      background: rgba(255, 255, 255, 0.06);
      font-family: monospace;
      font-size: 0.82rem;
      word-break: break-all;
      opacity: 0.9;
    }
    .orca-confirm-danger-btn {
      background: #c62828;
      color: #ffffff;
      border: 1px solid #ef5350;
      border-radius: 6px;
      padding: 8px 14px;
      font-weight: 600;
      cursor: pointer;
    }
    .orca-confirm-danger-btn:hover {
      background: #e53935;
    }
    .orca-confirm-danger-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    /* Camera Expand / PiP controls */
    .orca-cam-actions {
      margin-left: auto;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .orca-cam-expand-btn {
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
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .orca-cam-expand-btn:hover {
      background: rgba(255, 255, 255, 0.18);
    }
    .orca-cam-expand-btn.active {
      background: rgba(0, 150, 136, 0.35);
      border-color: rgba(0, 188, 170, 0.7);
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
    hydrateLucideIcons(['minimize-2', 'maximize-2'], btn);
  }
}

async function toggleCameraPip(): Promise<void> {
  const pipBtn = document.getElementById('orca-cam-pip-btn') as HTMLButtonElement | null;
  if (pipBtn) {
    pipBtn.disabled = true;
  }
  try {
    const contextId = getCurrentContextId();
    const query = contextId ? `?contextId=${encodeURIComponent(contextId)}` : '';
    const res = await apiRequest<{ success: boolean; open?: boolean; error?: string }>(
      `/api/orca-sync/camera-pip${query}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'toggle' }),
      }
    );
    if (!res.success) {
      showToast(res.error || 'Could not open Camera PiP', 'error');
      return;
    }
    if (pipBtn) {
      pipBtn.classList.toggle('active', Boolean(res.open));
    }
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not toggle Camera PiP', 'error');
  } finally {
    if (pipBtn) {
      pipBtn.disabled = false;
    }
  }
}

export function attachCameraExpandButton(): void {
  const panel = document.getElementById('camera-panel');
  if (!panel) {
    return;
  }
  const header = panel.querySelector('.panel-header');
  if (header && !document.getElementById('orca-cam-actions')) {
    const actions = document.createElement('div');
    actions.id = 'orca-cam-actions';
    actions.className = 'orca-cam-actions';

    const pipBtn = document.createElement('button');
    pipBtn.id = 'orca-cam-pip-btn';
    pipBtn.type = 'button';
    pipBtn.className = 'orca-cam-expand-btn';
    pipBtn.title = 'Open always-on-top floating Camera PiP window';
    pipBtn.innerHTML = '<i data-lucide="picture-in-picture-2" aria-hidden="true"></i><span>PiP</span>';
    pipBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void toggleCameraPip();
    });

    const expandBtn = document.createElement('button');
    expandBtn.id = 'orca-cam-expand-btn';
    expandBtn.type = 'button';
    expandBtn.className = 'orca-cam-expand-btn';
    expandBtn.title = 'Expand camera view (or double-click video)';
    expandBtn.innerHTML = '<i data-lucide="maximize-2" aria-hidden="true"></i><span>Expand</span>';
    expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setCameraExpanded(!cameraExpanded);
    });

    actions.appendChild(pipBtn);
    actions.appendChild(expandBtn);
    header.appendChild(actions);
    hydrateLucideIcons(['picture-in-picture-2', 'maximize-2'], actions);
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
      hydrateLucideIcons(['refresh-cw'], btn);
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
            OrcaSlicer is currently open. <strong>Sync &amp; Relaunch Orca</strong> will quick-restart it and auto-restore your open project &amp; unsaved tweaks without overwriting presets.
          </div>
          <div id="orca-sync-slots" class="orca-sync-slots"></div>
          <details id="orca-sync-defaults" class="orca-sync-defaults">
            <summary>Material Defaults (auto-fill preset per material)</summary>
            <div id="orca-sync-defaults-list" class="orca-sync-defaults-list"></div>
            <div class="orca-sync-defaults-actions">
              <button id="orca-sync-save-defaults" class="secondary-btn" type="button" style="padding: 5px 10px; font-size: 0.8rem;">Save Defaults</button>
            </div>
          </details>
          <label id="orca-sync-preserve-wrap" class="orca-sync-checkbox hidden" style="margin-top: 8px;">
            <input type="checkbox" id="orca-sync-preserve-project" checked />
            <span>Preserve open project &amp; auto-restore (skips Save/Discard preset prompt)</span>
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
    document.getElementById('orca-sync-save-defaults')?.addEventListener('click', () => {
      void saveOrcaMaterialDefaults();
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
    const preserveWrap = document.getElementById('orca-sync-preserve-wrap');
    if (preserveWrap) {
      preserveWrap.classList.toggle('hidden', !res.orcaRunning);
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
      select.dataset.materialType = slot.materialType.trim().toUpperCase();
      for (const preset of res.availablePresets) {
        const opt = document.createElement('option');
        opt.value = preset;
        opt.textContent = preset;
        if (preset === slot.suggestedPreset) {
          opt.selected = true;
        }
        select.appendChild(opt);
      }

      const applyAllBtn = document.createElement('button');
      applyAllBtn.type = 'button';
      applyAllBtn.className = 'orca-sync-all-btn';
      applyAllBtn.textContent = 'All';
      applyAllBtn.title = `Apply this preset to all ${slot.materialType} slots`;
      applyAllBtn.addEventListener('click', () => {
        const chosenPreset = select.value;
        const matKey = slot.materialType.trim().toUpperCase();
        document.querySelectorAll<HTMLSelectElement>('#orca-sync-slots .orca-sync-select').forEach((other) => {
          if (other.dataset.materialType === matKey) {
            other.value = chosenPreset;
          }
        });
        showToast(`Applied "${chosenPreset}" to all ${slot.materialType} slots`, 'info');
      });

      row.appendChild(lbl);
      row.appendChild(colorCell);
      row.appendChild(matEl);
      row.appendChild(select);
      row.appendChild(applyAllBtn);
      slotsEl.appendChild(row);
    }

    renderMaterialDefaultsList(res.materialMapping ?? {}, res.availablePresets, res.slots);
  } catch (error) {
    metaEl.textContent = error instanceof Error ? error.message : 'Failed to load Orca sync status.';
  } finally {
    setButtonsDisabled(false);
  }
}

const CORE_DEFAULT_MATERIALS = ['PLA', 'HS PLA', 'PETG', 'HS PETG', 'ASA', 'ABS', 'TPU'];

function renderMaterialDefaultsList(
  mapping: Record<string, string>,
  availablePresets: string[],
  slots: OrcaSyncSlot[]
): void {
  const listEl = document.getElementById('orca-sync-defaults-list');
  if (!listEl) {
    return;
  }
  listEl.innerHTML = '';

  const materials: string[] = [...CORE_DEFAULT_MATERIALS];
  for (const s of slots) {
    const key = (s.materialType || '').trim().toUpperCase();
    if (key && !materials.includes(key)) {
      materials.push(key);
    }
  }

  for (const mat of materials) {
    const row = document.createElement('div');
    row.className = 'orca-sync-default-row';

    const label = document.createElement('span');
    label.className = 'orca-sync-default-label';
    label.textContent = mat;

    const select = document.createElement('select');
    select.className = 'orca-sync-select orca-default-select';
    select.dataset.defaultMaterial = mat;

    const currentVal = mapping[mat] || '';
    for (const preset of availablePresets) {
      const opt = document.createElement('option');
      opt.value = preset;
      opt.textContent = preset;
      if (preset === currentVal) {
        opt.selected = true;
      }
      select.appendChild(opt);
    }

    // Immediately reflect default change in any matching slot dropdowns above
    select.addEventListener('change', () => {
      const chosen = select.value;
      document.querySelectorAll<HTMLSelectElement>('#orca-sync-slots .orca-sync-select').forEach((slotSel) => {
        if (slotSel.dataset.materialType === mat) {
          slotSel.value = chosen;
        }
      });
    });

    row.appendChild(label);
    row.appendChild(select);
    listEl.appendChild(row);
  }
}

function collectMaterialDefaults(): Record<string, string> {
  const mapping: Record<string, string> = {};
  document.querySelectorAll<HTMLSelectElement>('#orca-sync-defaults-list .orca-default-select').forEach((sel) => {
    const mat = sel.dataset.defaultMaterial;
    if (mat && sel.value) {
      mapping[mat] = sel.value;
    }
  });
  return mapping;
}

async function saveOrcaMaterialDefaults(): Promise<void> {
  const btn = document.getElementById('orca-sync-save-defaults') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  try {
    const mapping = collectMaterialDefaults();
    const res = await apiRequest<{ success: boolean; error?: string }>('/api/orca-sync/mapping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mapping }),
    });
    if (res.success) {
      showToast('Material defaults saved', 'success');
    } else {
      showToast(res.error || 'Failed to save material defaults', 'error');
    }
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Failed to save material defaults', 'error');
  } finally {
    if (btn) btn.disabled = false;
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

  const materialMapping = collectMaterialDefaults();
  const preserveProject =
    (document.getElementById('orca-sync-preserve-project') as HTMLInputElement | null)?.checked ?? true;
  setButtonsDisabled(true);

  try {
    const contextId = getCurrentContextId();
    const query = contextId ? `?contextId=${encodeURIComponent(contextId)}` : '';
    const res = await apiRequest<OrcaSyncApplyResponse>(`/api/orca-sync/sync${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slots: slotsPayload,
        materialMapping,
        relaunchOrca,
        preserveProject,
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
    const previewContainer =
      document.getElementById('model-preview-image') ||
      document.querySelector<HTMLElement>('[data-component-id="model-preview"] .panel-content');
    const img = previewContainer?.querySelector<HTMLImageElement>('img');
    if (img && (img.dataset.orcaHd !== activeJobName || img.src !== hdThumbDataUrl)) {
      img.src = hdThumbDataUrl;
      img.dataset.orcaHd = activeJobName;
      img.style.objectFit = 'contain';
    }
  }

  if (hdThumbTotalTimeText) {
    const totalEl = document.getElementById('job-total-time');
    if (totalEl && totalEl.textContent !== hdThumbTotalTimeText) {
      totalEl.textContent = hdThumbTotalTimeText;
      totalEl.dataset.orcaFilled = activeJobName;
    }
  }

  if (hdThumbWeightGrams !== null) {
    const weightEl = document.getElementById('job-weight');
    if (weightEl) {
      const current = (weightEl.textContent || '').trim();
      const formatted = hdThumbWeightGrams < 100 ? `${hdThumbWeightGrams.toFixed(1)}g` : `${Math.round(hdThumbWeightGrams)}g`;
      if (
        (current === '--' || current === '0g' || current === '' || weightEl.dataset.orcaFilled === activeJobName) &&
        current !== formatted
      ) {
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
      if (
        (current === '--' || current === '0.0m' || current === '' || lengthEl.dataset.orcaFilled === activeJobName) &&
        current !== formatted
      ) {
        lengthEl.textContent = formatted;
        lengthEl.dataset.orcaFilled = activeJobName;
      }
    }
  }

  const plateEl = document.getElementById('c5-plate-type');
  if (plateEl) {
    if (hdThumbPlateType) {
      if (plateEl.textContent !== hdThumbPlateType) {
        plateEl.textContent = hdThumbPlateType;
      }
      if (plateEl.classList.contains('hidden')) {
        plateEl.classList.remove('hidden');
      }
    } else {
      if (plateEl.textContent !== '') {
        plateEl.textContent = '';
      }
      if (!plateEl.classList.contains('hidden')) {
        plateEl.classList.add('hidden');
      }
    }
  }
}

function hasCachedOrcaMeta(): boolean {
  return (
    Boolean(hdThumbDataUrl) ||
    hdThumbWeightGrams !== null ||
    hdThumbLengthMeters !== null ||
    Boolean(hdThumbTotalTimeText) ||
    Boolean(hdThumbPlateType)
  );
}

async function ensureHdThumbnail(jobName: string, totalLayers: number, forceRefresh = false): Promise<void> {
  if (!jobName) {
    activeJobName = '';
    activeTotalLayers = 0;
    const plateEl = document.getElementById('c5-plate-type');
    if (plateEl) {
      plateEl.textContent = '';
      plateEl.classList.add('hidden');
    }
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
    hdThumbTotalTimeText = null;
    hdThumbPlateType = null;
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

  // On miss, retry every 5s for the first 5 attempts, then back off to every 15s while print stays active
  const now = Date.now();
  if (hdThumbJob === jobName && !hasCachedOrcaMeta()) {
    const cooldownMs = hdThumbMissCount >= 5 ? 15000 : 5000;
    if (now - hdThumbLastFetchMs < cooldownMs) {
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
    if (
      res.success &&
      (res.dataUrl ||
        typeof res.estimatedWeight === 'number' ||
        typeof res.estimatedLength === 'number' ||
        Boolean(res.estimatedTimeText) ||
        Boolean(res.plateType))
    ) {
      hdThumbDataUrl = res.dataUrl ?? null;
      hdThumbWeightGrams = typeof res.estimatedWeight === 'number' ? res.estimatedWeight : null;
      hdThumbLengthMeters = typeof res.estimatedLength === 'number' ? res.estimatedLength : null;
      hdThumbTotalTimeText = res.estimatedTimeText ?? null;
      hdThumbPlateType = res.plateType ?? null;
      hdThumbMissCount = 0;
      applyHdThumbnailToDom();
    } else {
      hdThumbDataUrl = null;
      hdThumbWeightGrams = null;
      hdThumbLengthMeters = null;
      hdThumbTotalTimeText = null;
      hdThumbPlateType = null;
      hdThumbMissCount += 1;
    }
  } catch {
    hdThumbJob = jobName;
    hdThumbDataUrl = null;
    hdThumbWeightGrams = null;
    hdThumbLengthMeters = null;
    hdThumbTotalTimeText = null;
    hdThumbPlateType = null;
    hdThumbMissCount += 1;
  } finally {
    hdThumbInFlight = false;
  }
}

let pendingDangerAction: 'pause' | 'cancel' | null = null;

function ensureDangerConfirmModal(): void {
  if (document.getElementById('orca-confirm-modal')) {
    return;
  }
  const modal = document.createElement('div');
  modal.id = 'orca-confirm-modal';
  modal.className = 'modal hidden';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'orca-confirm-title');
  modal.innerHTML = `
    <div class="modal-content">
      <div class="modal-header">
        <h2 id="orca-confirm-title">Confirm Action</h2>
        <button id="orca-confirm-close" class="close-btn" type="button" aria-label="Close">&times;</button>
      </div>
      <div class="modal-body">
        <div id="orca-confirm-message" class="orca-confirm-body"></div>
        <div id="orca-confirm-job" class="orca-confirm-job hidden"></div>
      </div>
      <div class="modal-footer">
        <div class="orca-sync-footer-actions">
          <button id="orca-confirm-keep" class="secondary-btn" type="button">Keep Printing</button>
          <button id="orca-confirm-proceed" class="orca-confirm-danger-btn" type="button">Confirm</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  document.getElementById('orca-confirm-close')?.addEventListener('click', closeDangerConfirmModal);
  document.getElementById('orca-confirm-keep')?.addEventListener('click', closeDangerConfirmModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      closeDangerConfirmModal();
    }
  });
  document.getElementById('orca-confirm-proceed')?.addEventListener('click', () => {
    void executeConfirmedDangerAction();
  });
}

function closeDangerConfirmModal(): void {
  pendingDangerAction = null;
  document.getElementById('orca-confirm-modal')?.classList.add('hidden');
}

function openDangerConfirmModal(action: 'pause' | 'cancel'): void {
  ensureDangerConfirmModal();
  pendingDangerAction = action;

  const titleEl = document.getElementById('orca-confirm-title');
  const msgEl = document.getElementById('orca-confirm-message');
  const jobEl = document.getElementById('orca-confirm-job');
  const proceedBtn = document.getElementById('orca-confirm-proceed') as HTMLButtonElement | null;

  if (action === 'cancel') {
    if (titleEl) titleEl.textContent = 'Cancel Print?';
    if (msgEl) msgEl.textContent = 'Are you sure you want to cancel the active print? This cannot be undone.';
    if (proceedBtn) proceedBtn.textContent = 'Cancel Print';
  } else {
    if (titleEl) titleEl.textContent = 'Pause Print?';
    if (msgEl) msgEl.textContent = 'Are you sure you want to pause the active print?';
    if (proceedBtn) proceedBtn.textContent = 'Pause Print';
  }

  const jobLabel = activeJobName || document.getElementById('current-job')?.textContent?.trim() || '';
  if (jobEl) {
    if (jobLabel && jobLabel !== 'No active job' && jobLabel !== '--') {
      jobEl.textContent = jobLabel;
      jobEl.classList.remove('hidden');
    } else {
      jobEl.classList.add('hidden');
    }
  }

  if (proceedBtn) {
    proceedBtn.disabled = false;
  }
  document.getElementById('orca-confirm-modal')?.classList.remove('hidden');
}

async function executeConfirmedDangerAction(): Promise<void> {
  const action = pendingDangerAction;
  if (!action) {
    return;
  }
  const proceedBtn = document.getElementById('orca-confirm-proceed') as HTMLButtonElement | null;
  if (proceedBtn) {
    proceedBtn.disabled = true;
  }
  try {
    await sendPrinterCommand(action === 'cancel' ? 'control/cancel' : 'control/pause');
  } finally {
    closeDangerConfirmModal();
  }
}

export function setupOrcaSyncHandlers(): void {
  if (initialized) {
    return;
  }
  initialized = true;
  injectStyles();
  injectButtonAndModal();
  ensureDangerConfirmModal();
  attachCameraExpandButton();

  // Intercept Pause / Cancel Print clicks in capture phase so confirmation runs before dispatch
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target as HTMLElement | null;
      const button = target?.closest('button') as HTMLButtonElement | null;
      if (!button || button.disabled) {
        return;
      }
      if (button.id === 'btn-pause' || button.id === 'btn-cancel') {
        event.preventDefault();
        event.stopImmediatePropagation();
        openDangerConfirmModal(button.id === 'btn-cancel' ? 'cancel' : 'pause');
      }
    },
    true
  );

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
      void ensureHdThumbnail('', 0);
    }
  });

  // Re-attach Camera Expand/PiP buttons and keep HD preview + Model Info stats applied on panel re-renders.
  // Throttled via rAF so DOM updates can never spin a synchronous microtask MutationObserver loop.
  let observerRafPending = false;
  const observer = new MutationObserver(() => {
    if (observerRafPending) {
      return;
    }
    observerRafPending = true;
    window.requestAnimationFrame(() => {
      observerRafPending = false;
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
  });
  observer.observe(document.body, { childList: true, subtree: true });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (pendingDangerAction) {
        closeDangerConfirmModal();
      } else if (cameraExpanded) {
        setCameraExpanded(false);
      }
    }
  });
}
