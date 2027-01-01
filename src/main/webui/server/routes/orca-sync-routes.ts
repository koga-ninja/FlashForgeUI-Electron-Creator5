/**
 * @fileoverview OrcaSlicer filament sync API routes for the WebUI server.
 *
 * Bridges the active printer's live material station (IFS) slots directly into
 * OrcaSlicer's OrcaSlicer.conf preset entry with a valid MD5 checksum, optional
 * material-to-preset mapping persistence, and safe OrcaSlicer close/relaunch.
 * Kept isolated in its own route module to minimize upstream merge conflicts.
 */

import { execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import { app } from 'electron';
import type { Response, Router } from 'express';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { toAppError } from '../../../utils/error.utils.js';
import type { AuthenticatedRequest } from '../auth-middleware.js';
import { type RouteDependencies, resolveContext, sendErrorResponse } from './route-helpers.js';

const execFileAsync = promisify(execFile);

interface OrcaSlotSelection {
  slotId: number;
  materialType: string;
  color: string;
  isEmpty: boolean;
  preset: string;
}

interface OrcaPresetEntry {
  machine?: string;
  filament?: string;
  filament_01?: string;
  filament_02?: string;
  filament_03?: string;
  filament_colors?: string;
  filament_multi_colors?: string;
  filament_color_types?: string;
  filament_is_mixed?: string;
  filament_mixed_components?: string;
  filament_mixed_gradient?: string;
  filament_mixed_gradient_curve?: string;
  filament_mixed_gradient_per_part?: string;
  filament_mixed_gradient_range?: string;
  filament_mixed_sublayer_ratios?: string;
  [key: string]: unknown;
}

interface OrcaConfData {
  app?: {
    preset_folder?: string;
  };
  presets?: {
    machine?: string;
  };
  orca_presets?: OrcaPresetEntry[];
  [key: string]: unknown;
}

const DEFAULT_MATERIAL_MAPPING: Record<string, string> = {
  PLA: 'Generic PLA @System',
  'HS PLA': 'Generic PLA @System',
  'PLA+': 'Generic PLA @System',
  'PLA SILK': 'Generic PLA @System',
  'PLA MATTE': 'Generic PLA @System',
  PETG: 'Generic PETG @System',
  'HS PETG': 'Generic PETG @System',
  ASA: 'Generic ASA @System',
  ABS: 'Generic ABS @System',
  TPU: 'Generic TPU @System',
  DEFAULT: 'Generic PLA @System',
};

function getOrcaDataDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(app.getPath('home'), 'AppData', 'Roaming');
    return path.join(appData, 'OrcaSlicer');
  }
  if (process.platform === 'darwin') {
    return path.join(app.getPath('home'), 'Library', 'Application Support', 'OrcaSlicer');
  }
  return path.join(app.getPath('home'), '.config', 'OrcaSlicer');
}

function getOrcaConfPath(): string {
  return path.join(getOrcaDataDir(), 'OrcaSlicer.conf');
}

function getMappingPath(): string {
  return path.join(app.getPath('userData'), 'orca-sync-mapping.json');
}

function loadMaterialMapping(): Record<string, string> {
  try {
    const raw = fs.readFileSync(getMappingPath(), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, string>;
    return { ...DEFAULT_MATERIAL_MAPPING, ...parsed };
  } catch {
    return { ...DEFAULT_MATERIAL_MAPPING };
  }
}

function saveMaterialMapping(mapping: Record<string, string>): void {
  const filePath = getMappingPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(mapping, null, 2)}\n`, 'utf8');
}

function normalizeHexColor(hex: string | null | undefined): string {
  if (!hex || typeof hex !== 'string') {
    return '#26A69A';
  }
  let clean = hex.trim().toUpperCase();
  if (!clean.startsWith('#')) {
    clean = `#${clean}`;
  }
  return /^#[0-9A-F]{6}$/.test(clean) ? clean : '#26A69A';
}

function readOrcaConf(): { json: OrcaConfData; confPath: string } {
  const confPath = getOrcaConfPath();
  if (!fs.existsSync(confPath)) {
    throw new Error(`OrcaSlicer.conf not found at ${confPath}`);
  }
  const raw = fs.readFileSync(confPath, 'utf8');
  const idx = raw.lastIndexOf('# MD5 checksum ');
  const body = (idx >= 0 ? raw.slice(0, idx) : raw).trimEnd();
  return { json: JSON.parse(body) as OrcaConfData, confPath };
}

function writeOrcaConf(jsonObj: OrcaConfData): { md5: string; backupPath: string } {
  const confPath = getOrcaConfPath();
  const backupPath = `${confPath}.c5sync.bak`;
  if (fs.existsSync(confPath)) {
    fs.copyFileSync(confPath, backupPath);
  }
  const lfBody = JSON.stringify(jsonObj, null, '\t');
  const md5 = crypto.createHash('md5').update(lfBody, 'utf8').digest('hex').toUpperCase();
  const lineEnding = process.platform === 'win32' ? '\r\n' : '\n';
  const output = `${lfBody.replace(/\n/g, lineEnding)}${lineEnding}# MD5 checksum ${md5}${lineEnding}`;
  fs.writeFileSync(confPath, output, 'utf8');
  return { md5, backupPath };
}

function getOrcaUserDir(conf: OrcaConfData): string {
  const folder = conf.app?.preset_folder || 'default';
  const candidate = path.join(getOrcaDataDir(), 'user', folder);
  return fs.existsSync(candidate) ? candidate : path.join(getOrcaDataDir(), 'user', 'default');
}

function listOrcaFilamentPresets(conf: OrcaConfData): string[] {
  const presets = new Set<string>([
    'Generic PLA @System',
    'Generic PETG @System',
    'Generic ASA @System',
    'Generic ABS @System',
    'Generic TPU @System',
  ]);
  const userDir = getOrcaUserDir(conf);
  const dirs = [path.join(userDir, 'filament'), path.join(userDir, 'filament', 'base')];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      continue;
    }
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) {
        continue;
      }
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as { name?: string };
        if (data.name) {
          presets.add(data.name);
        }
      } catch {
        // Skip unreadable preset files
      }
    }
  }
  return Array.from(presets).sort((a, b) => a.localeCompare(b));
}

function resolveTargetMachineName(conf: OrcaConfData, preferredName?: string): string {
  const entries = conf.orca_presets ?? [];
  if (preferredName && entries.some((e) => e.machine === preferredName)) {
    return preferredName;
  }

  // Prefer active machine in OrcaSlicer if it's a Creator/Flashforge machine
  const activeMachine = conf.presets?.machine;
  if (activeMachine && /creator|flashforge|ad5x/i.test(activeMachine) && entries.some((e) => e.machine === activeMachine)) {
    return activeMachine;
  }

  // Otherwise scan user machine JSONs for host_type=flashforge
  const userDir = getOrcaUserDir(conf);
  const machineDir = path.join(userDir, 'machine');
  if (fs.existsSync(machineDir)) {
    for (const file of fs.readdirSync(machineDir)) {
      if (!file.endsWith('.json')) {
        continue;
      }
      try {
        const data = JSON.parse(fs.readFileSync(path.join(machineDir, file), 'utf8')) as {
          name?: string;
          host_type?: string;
        };
        if (data.host_type === 'flashforge' && data.name && entries.some((e) => e.machine === data.name)) {
          return data.name;
        }
      } catch {
        // ignore
      }
    }
  }

  const creatorEntry = entries.find((e) => e.machine && /creator|ad5x/i.test(e.machine));
  if (creatorEntry?.machine) {
    return creatorEntry.machine;
  }
  if (activeMachine && entries.some((e) => e.machine === activeMachine)) {
    return activeMachine;
  }
  throw new Error('No matching Creator 5 / Flashforge machine preset found in OrcaSlicer.conf');
}

function mapMaterialToPreset(
  materialType: string,
  mapping: Record<string, string>,
  availablePresets: string[]
): string {
  const key = (materialType || '').trim().toUpperCase();
  const pick = (candidate: string | undefined): string | null =>
    candidate && availablePresets.includes(candidate) ? candidate : null;

  const exact = pick(mapping[key]);
  if (exact) {
    return exact;
  }
  for (const [matKey, presetName] of Object.entries(mapping)) {
    if (matKey !== 'DEFAULT' && key.includes(matKey.toUpperCase())) {
      const matched = pick(presetName);
      if (matched) {
        return matched;
      }
    }
  }
  return pick(mapping.DEFAULT) || availablePresets[0] || 'Generic PLA @System';
}

async function isOrcaSlicerRunning(): Promise<boolean> {
  if (process.platform !== 'win32') {
    return false;
  }
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq orca-slicer.exe', '/NH']);
    return stdout.toLowerCase().includes('orca-slicer.exe');
  } catch {
    return false;
  }
}

async function closeOrcaSlicerGracefully(): Promise<boolean> {
  if (process.platform !== 'win32') {
    return true;
  }
  if (!(await isOrcaSlicerRunning())) {
    return true;
  }
  try {
    const psScript = [
      "$procs = Get-Process -Name 'orca-slicer' -ErrorAction SilentlyContinue",
      'foreach ($p in $procs) { try { [void]$p.CloseMainWindow() } catch {} }',
      'for ($i = 0; $i -lt 30; $i++) {',
      '  Start-Sleep -Milliseconds 250',
      "  if (-not (Get-Process -Name 'orca-slicer' -ErrorAction SilentlyContinue)) { Start-Sleep -Milliseconds 400; exit 0 }",
      '}',
      'exit 1',
    ].join('; ');
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], { timeout: 12000 });
    return true;
  } catch {
    return false;
  }
}

function launchOrcaSlicer(): boolean {
  if (process.platform !== 'win32') {
    return false;
  }
  const candidates = [
    'C:\\Program Files\\OrcaSlicer\\orca-slicer.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OrcaSlicer', 'orca-slicer.exe'),
  ];
  const exePath = candidates.find((p) => p && fs.existsSync(p));
  if (!exePath) {
    return false;
  }
  const child = spawn(exePath, [], { detached: true, stdio: 'ignore' });
  child.unref();
  return true;
}

export function registerOrcaSyncRoutes(router: Router, deps: RouteDependencies): void {
  router.get('/orca-sync/status', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextResult = resolveContext(req, deps, { requireBackendReady: true });
      if (!contextResult.success) {
        return sendErrorResponse(res, contextResult.statusCode, contextResult.error);
      }

      const { contextId } = contextResult;
      const matStatus = deps.backendManager.getMaterialStationStatus(contextId);
      if (!matStatus || !Array.isArray(matStatus.slots) || matStatus.slots.length === 0) {
        return sendErrorResponse(res, 404, 'Material station slots are not available on the active printer');
      }

      const { json: conf } = readOrcaConf();
      const machineName = resolveTargetMachineName(conf);
      const availablePresets = listOrcaFilamentPresets(conf);
      const mapping = loadMaterialMapping();
      const orcaRunning = await isOrcaSlicerRunning();

      const slots = [...matStatus.slots]
        .sort((a, b) => a.slotId - b.slotId)
        .slice(0, 4)
        .map((s) => {
          const materialType = (s.materialType || '').trim() || 'PLA';
          return {
            slotId: s.slotId,
            materialType,
            materialColor: normalizeHexColor(s.materialColor),
            isEmpty: Boolean(s.isEmpty),
            suggestedPreset: mapMaterialToPreset(materialType, mapping, availablePresets),
          };
        });

      return res.json({
        success: true,
        machineName,
        orcaRunning,
        slots,
        availablePresets,
      });
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse(res, 500, appError.message);
    }
  });

  router.post('/orca-sync/sync', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        slots?: OrcaSlotSelection[];
        saveMapping?: boolean;
        relaunchOrca?: boolean;
        machineName?: string;
      };

      const relaunchOrca = Boolean(body.relaunchOrca);
      const wasRunning = await isOrcaSlicerRunning();

      if (relaunchOrca && wasRunning) {
        const closed = await closeOrcaSlicerGracefully();
        if (!closed) {
          return sendErrorResponse(
            res,
            409,
            'Could not close OrcaSlicer automatically (it may have an unsaved project prompt). Close OrcaSlicer manually and try again.'
          );
        }
      }

      const { json: conf } = readOrcaConf();
      const targetMachineName = resolveTargetMachineName(conf, body.machineName);
      const availablePresets = listOrcaFilamentPresets(conf);
      const mapping = loadMaterialMapping();

      let selections = body.slots;
      if (!Array.isArray(selections) || selections.length === 0) {
        const contextResult = resolveContext(req, deps, { requireBackendReady: true });
        if (!contextResult.success) {
          return sendErrorResponse(res, contextResult.statusCode, contextResult.error);
        }
        const matStatus = deps.backendManager.getMaterialStationStatus(contextResult.contextId);
        if (!matStatus || !Array.isArray(matStatus.slots) || matStatus.slots.length === 0) {
          return sendErrorResponse(res, 404, 'Material station slots are not available on the active printer');
        }
        selections = [...matStatus.slots]
          .sort((a, b) => a.slotId - b.slotId)
          .slice(0, 4)
          .map((s) => {
            const materialType = (s.materialType || '').trim() || 'PLA';
            return {
              slotId: s.slotId,
              materialType,
              color: normalizeHexColor(s.materialColor),
              isEmpty: Boolean(s.isEmpty),
              preset: mapMaterialToPreset(materialType, mapping, availablePresets),
            };
          });
      }

      if (body.saveMapping) {
        for (const s of selections) {
          if (s.materialType && s.preset && !s.isEmpty) {
            mapping[s.materialType.trim().toUpperCase()] = s.preset;
          }
        }
        saveMaterialMapping(mapping);
      }

      const entries = conf.orca_presets ?? [];
      const target = entries.find((e) => e.machine === targetMachineName);
      if (!target) {
        return sendErrorResponse(res, 404, `Preset entry for "${targetMachineName}" not found in OrcaSlicer.conf`);
      }

      const normalizedSlots = selections.slice(0, 4);
      while (normalizedSlots.length < 4) {
        normalizedSlots.push({
          slotId: normalizedSlots.length + 1,
          materialType: 'PLA',
          color: '#26A69A',
          isEmpty: true,
          preset: 'Generic PLA @System',
        });
      }

      target.filament = normalizedSlots[0].preset;
      target.filament_01 = normalizedSlots[1].preset;
      target.filament_02 = normalizedSlots[2].preset;
      target.filament_03 = normalizedSlots[3].preset;

      const colorsCsv = normalizedSlots.map((s) => normalizeHexColor(s.color)).join(',');
      target.filament_colors = colorsCsv;
      target.filament_multi_colors = colorsCsv;
      target.filament_color_types = '1,1,1,1';
      target.filament_is_mixed = '0,0,0,0';
      target.filament_mixed_components = '|||';
      target.filament_mixed_gradient = '0,0,0,0';
      target.filament_mixed_gradient_curve = ';;;';
      target.filament_mixed_gradient_per_part = '0,0,0,0';
      target.filament_mixed_gradient_range = '|||';
      target.filament_mixed_sublayer_ratios = '|||';

      const { md5 } = writeOrcaConf(conf);
      const relaunched = relaunchOrca ? launchOrcaSlicer() : false;

      return res.json({
        success: true,
        machineName: targetMachineName,
        md5,
        relaunched,
        orcaWasRunning: wasRunning,
        slots: normalizedSlots,
      });
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse(res, 500, appError.message);
    }
  });

  router.get('/orca-sync/hd-thumbnail', async (req: AuthenticatedRequest, res: Response) => {
    try {
      let jobName = typeof req.query.jobName === 'string' ? req.query.jobName.trim() : '';
      let totalLayers = typeof req.query.totalLayers === 'string' ? Number.parseInt(req.query.totalLayers, 10) : 0;

      if (!jobName) {
        const contextResult = resolveContext(req, deps, { requireBackendReady: true });
        if (contextResult.success) {
          const statusRes = await deps.backendManager.getPrinterStatus(contextResult.contextId);
          const status = statusRes.status as { currentJob?: string; totalLayers?: number } | undefined;
          if (status?.currentJob) {
            jobName = status.currentJob;
          }
          if (!totalLayers && typeof status?.totalLayers === 'number') {
            totalLayers = status.totalLayers;
          }
        }
      }

      if (!jobName) {
        return res.json({ success: false, error: 'No active job' });
      }

      const match = resolveAndCacheHdThumbnail(jobName, Number.isFinite(totalLayers) ? totalLayers : 0);
      if (!match) {
        return res.json({ success: false, error: 'No matching OrcaSlicer HD thumbnail found' });
      }

      return res.json({
        success: true,
        jobName,
        width: match.width,
        height: match.height,
        source: match.source,
        dataUrl: match.base64 ? `data:image/png;base64,${match.base64}` : undefined,
        estimatedWeight: match.weightGrams,
        estimatedLength: match.lengthMeters,
      });
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse(res, 500, appError.message);
    }
  });

  startHdThumbnailBackgroundCapture(deps);
}

interface HdThumbCandidate {
  filePath: string;
  mtimeMs: number;
  sessionDir: string;
}

interface ExtractedThumb {
  width: number;
  height: number;
  base64: string;
  mtimeMs: number;
  weightGrams?: number;
  lengthMeters?: number;
  source?: 'live' | 'cache';
}

interface CachedThumbMeta {
  width?: number;
  height?: number;
  mtimeMs?: number;
  weightGrams?: number;
  lengthMeters?: number;
}

let hdCaptureTimerStarted = false;

function getHdThumbCacheDir(): string {
  return path.join(app.getPath('userData'), 'hd-thumbnails');
}

function getHdThumbCacheBase(jobName: string): string {
  const safe = jobName.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);
  const hash = crypto.createHash('md5').update(jobName, 'utf8').digest('hex').slice(0, 8);
  return path.join(getHdThumbCacheDir(), `${safe}_${hash}`);
}

function getHdThumbCacheFile(jobName: string): string {
  return `${getHdThumbCacheBase(jobName)}.png`;
}

function getHdThumbMetaFile(jobName: string): string {
  return `${getHdThumbCacheBase(jobName)}.meta.json`;
}

function readPngDimensions(buf: Buffer): { width: number; height: number } {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }
  return { width: 0, height: 0 };
}

function saveHdThumbToCache(jobName: string, thumb: ExtractedThumb): void {
  try {
    const cacheFile = getHdThumbCacheFile(jobName);
    const metaFile = getHdThumbMetaFile(jobName);
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const mtime = new Date(thumb.mtimeMs);
    if (thumb.base64) {
      const buf = Buffer.from(thumb.base64, 'base64');
      fs.writeFileSync(cacheFile, buf);
      fs.utimesSync(cacheFile, mtime, mtime);
    }
    const meta: CachedThumbMeta = {
      width: thumb.width,
      height: thumb.height,
      mtimeMs: thumb.mtimeMs,
      weightGrams: thumb.weightGrams,
      lengthMeters: thumb.lengthMeters,
    };
    fs.writeFileSync(metaFile, `${JSON.stringify(meta)}\n`, 'utf8');
    fs.utimesSync(metaFile, mtime, mtime);
  } catch {
    // Non-fatal cache write error
  }
}

function loadHdThumbFromCache(jobName: string): ExtractedThumb | null {
  try {
    const cacheFile = getHdThumbCacheFile(jobName);
    const metaFile = getHdThumbMetaFile(jobName);
    let base64 = '';
    let width = 0;
    let height = 0;
    let mtimeMs = 0;
    let weightGrams: number | undefined;
    let lengthMeters: number | undefined;

    if (fs.existsSync(cacheFile)) {
      const stat = fs.statSync(cacheFile);
      const buf = fs.readFileSync(cacheFile);
      if (buf.length >= 64) {
        const dims = readPngDimensions(buf);
        width = dims.width;
        height = dims.height;
        base64 = buf.toString('base64');
        mtimeMs = stat.mtimeMs;
      }
    }

    if (fs.existsSync(metaFile)) {
      const stat = fs.statSync(metaFile);
      const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as CachedThumbMeta;
      if (typeof parsed.weightGrams === 'number' && Number.isFinite(parsed.weightGrams)) {
        weightGrams = parsed.weightGrams;
      }
      if (typeof parsed.lengthMeters === 'number' && Number.isFinite(parsed.lengthMeters)) {
        lengthMeters = parsed.lengthMeters;
      }
      if (!mtimeMs) {
        mtimeMs = typeof parsed.mtimeMs === 'number' ? parsed.mtimeMs : stat.mtimeMs;
      }
    }

    if (!base64 && weightGrams === undefined && lengthMeters === undefined) {
      return null;
    }

    return {
      width,
      height,
      base64,
      mtimeMs,
      weightGrams,
      lengthMeters,
      source: 'cache',
    };
  } catch {
    return null;
  }
}

function resolveAndCacheHdThumbnail(jobName: string, totalLayers: number): ExtractedThumb | null {
  const live = findOrcaHdThumbnail(jobName, totalLayers);
  const cached = loadHdThumbFromCache(jobName);

  // Prefer live OrcaSlicer temp thumbnail whenever available and at least as new as cache
  // (so re-slicing the exact same filename in a new color immediately refreshes the cache)
  if (live) {
    if (!cached || live.mtimeMs >= cached.mtimeMs) {
      saveHdThumbToCache(jobName, live);
      return { ...live, source: 'live' };
    }
  }

  return cached ?? (live ? { ...live, source: 'live' } : null);
}

function startHdThumbnailBackgroundCapture(deps: RouteDependencies): void {
  if (hdCaptureTimerStarted) {
    return;
  }
  hdCaptureTimerStarted = true;

  const timer = setInterval(() => {
    void (async () => {
      try {
        const activeId = deps.contextManager.getActiveContextId();
        if (!activeId) {
          return;
        }
        const statusRes = await deps.backendManager.getPrinterStatus(activeId);
        const status = statusRes.status as {
          printerState?: string;
          currentJob?: string;
          totalLayers?: number;
        } | undefined;
        const job = status?.currentJob?.trim();
        const state = (status?.printerState || '').toLowerCase();
        if (job && (state === 'printing' || state === 'preparing' || state === 'paused' || state === 'busy')) {
          resolveAndCacheHdThumbnail(job, typeof status?.totalLayers === 'number' ? status.totalLayers : 0);
        }
      } catch {
        // Silent background capture
      }
    })();
  }, 10000);
  timer.unref();
}

function collectRecentOrcaTempGcodes(maxFiles = 12): HdThumbCandidate[] {
  const baseDir = path.join(os.tmpdir(), 'orcaslicer_model');
  if (!fs.existsSync(baseDir)) {
    return [];
  }

  const candidates: HdThumbCandidate[] = [];
  try {
    const dayDirs = fs
      .readdirSync(baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(baseDir, d.name));

    for (const dayDir of dayDirs) {
      let sessions: fs.Dirent[] = [];
      try {
        sessions = fs.readdirSync(dayDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      } catch {
        continue;
      }

      for (const session of sessions) {
        const sessionDir = path.join(dayDir, session.name);
        const metaDir = path.join(sessionDir, 'Metadata');
        if (!fs.existsSync(metaDir)) {
          continue;
        }
        try {
          for (const entry of fs.readdirSync(metaDir)) {
            if (!entry.toLowerCase().endsWith('.gcode')) {
              continue;
            }
            const fullPath = path.join(metaDir, entry);
            const stat = fs.statSync(fullPath);
            candidates.push({ filePath: fullPath, mtimeMs: stat.mtimeMs, sessionDir });
          }
        } catch {
          // ignore unreadable metadata directory
        }
      }
    }
  } catch {
    return [];
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, maxFiles);
}

function readGcodeHeaderChunk(filePath: string, maxBytes = 327680): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function readGcodeTailChunk(filePath: string, maxBytes = 32768): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    if (len <= 0) {
      return '';
    }
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function sumCsvNumbers(raw: string): number | undefined {
  const nums = raw
    .split(',')
    .map((s) => Number.parseFloat(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  if (nums.length === 0) {
    return undefined;
  }
  const total = nums.reduce((acc, v) => acc + v, 0);
  return total > 0 ? total : undefined;
}

function extractFilamentStats(header: string, tail: string): { weightGrams?: number; lengthMeters?: number } {
  const combined = `${header}\n${tail}`;
  let weightGrams: number | undefined;
  let lengthMeters: number | undefined;

  const totalWeightMatch = combined.match(/;\s*total filament (?:used|weight)\s*\[g\]\s*[=:]\s*([0-9.,\s]+)/i);
  if (totalWeightMatch) {
    weightGrams = sumCsvNumbers(totalWeightMatch[1]);
  }
  if (weightGrams === undefined) {
    const weightMatch = combined.match(/;\s*filament used\s*\[g\]\s*[=:]\s*([0-9.,\s]+)/i);
    if (weightMatch) {
      weightGrams = sumCsvNumbers(weightMatch[1]);
    }
  }

  const totalLenMmMatch = combined.match(/;\s*total filament (?:used|length)\s*\[mm\]\s*[=:]\s*([0-9.,\s]+)/i);
  if (totalLenMmMatch) {
    const mm = sumCsvNumbers(totalLenMmMatch[1]);
    if (mm !== undefined) {
      lengthMeters = mm / 1000;
    }
  }
  if (lengthMeters === undefined) {
    const lenMmMatch = combined.match(/;\s*filament used\s*\[mm\]\s*[=:]\s*([0-9.,\s]+)/i);
    if (lenMmMatch) {
      const mm = sumCsvNumbers(lenMmMatch[1]);
      if (mm !== undefined) {
        lengthMeters = mm / 1000;
      }
    }
  }
  if (lengthMeters === undefined) {
    const lenMMatch = combined.match(/;\s*(?:total\s+)?filament (?:used|length)\s*\[m\]\s*[=:]\s*([0-9.,\s]+)/i);
    if (lenMMatch) {
      lengthMeters = sumCsvNumbers(lenMMatch[1]);
    }
  }

  return {
    weightGrams: weightGrams !== undefined ? Math.round(weightGrams * 100) / 100 : undefined,
    lengthMeters: lengthMeters !== undefined ? Math.round(lengthMeters * 100) / 100 : undefined,
  };
}

function extractLargestPngThumbnail(header: string, mtimeMs: number): ExtractedThumb | null {
  const regex = /;\s*thumbnail begin\s+(\d+)x(\d+)\s+\d+\r?\n([\s\S]*?);\s*thumbnail end/gi;
  let best: ExtractedThumb | null = null;
  let match: RegExpExecArray | null = regex.exec(header);

  while (match !== null) {
    const width = Number.parseInt(match[1], 10);
    const height = Number.parseInt(match[2], 10);
    const rawBody = match[3]
      .split(/\r?\n/)
      .map((line) => line.replace(/^;\s*/, '').trim())
      .join('');

    if (width > 0 && height > 0 && rawBody.length > 64) {
      if (!best || width * height > best.width * best.height) {
        best = { width, height, base64: rawBody, mtimeMs };
      }
    }
    match = regex.exec(header);
  }

  return best;
}

function buildCompactTimeToken(header: string): string | null {
  const m = header.match(/;\s*estimated printing time[^=]*=\s*(.+)/i);
  if (!m) {
    return null;
  }
  const raw = m[1].trim();
  const d = raw.match(/(\d+)\s*d/i)?.[1];
  const h = raw.match(/(\d+)\s*h/i)?.[1];
  const min = raw.match(/(\d+)\s*m/i)?.[1];
  const s = raw.match(/(\d+)\s*s/i)?.[1];
  let out = '';
  if (d && Number(d) > 0) out += `${Number(d)}d`;
  if (h && Number(h) > 0) out += `${Number(h)}h`;
  if (min && Number(min) > 0) out += `${Number(min)}m`;
  if (s && Number(s) > 0 && !d && !h) out += `${Number(s)}s`;
  return out || null;
}

function getSessionModelNames(sessionDir: string): string[] {
  const objDir = path.join(sessionDir, '3D', 'Objects');
  if (!fs.existsSync(objDir)) {
    return [];
  }
  try {
    return fs
      .readdirSync(objDir)
      .filter((f) => f.toLowerCase().endsWith('.model'))
      .map((f) => f.replace(/_\d+\.model$/i, '').replace(/\.model$/i, '').trim().toLowerCase())
      .filter((n) => n.length >= 3);
  } catch {
    return [];
  }
}

function findOrcaHdThumbnail(jobName: string, totalLayers: number): ExtractedThumb | null {
  const candidates = collectRecentOrcaTempGcodes(12);
  if (candidates.length === 0) {
    return null;
  }

  const jobLower = jobName.toLowerCase();
  let bestScore = 0;
  let bestCandidate: { cand: HdThumbCandidate; header: string; thumb: ExtractedThumb | null } | null = null;

  for (const cand of candidates) {
    let header = '';
    try {
      header = readGcodeHeaderChunk(cand.filePath);
    } catch {
      continue;
    }

    let score = 0;
    const timeToken = buildCompactTimeToken(header);
    if (timeToken && jobLower.includes(timeToken.toLowerCase())) {
      score += 5;
    }

    const layerMatch = header.match(/;\s*total layer number:\s*(\d+)/i);
    const fileLayers = layerMatch ? Number.parseInt(layerMatch[1], 10) : 0;
    if (totalLayers > 0 && fileLayers === totalLayers) {
      score += 4;
    }

    const modelNames = getSessionModelNames(cand.sessionDir);
    if (modelNames.some((name) => jobLower.includes(name))) {
      score += 3;
    }

    if (score < 3 || score <= bestScore) {
      continue;
    }

    const rawThumb = extractLargestPngThumbnail(header, cand.mtimeMs);
    const hdThumb = rawThumb && (rawThumb.width > 110 || rawThumb.height > 110) ? rawThumb : null;
    bestScore = score;
    bestCandidate = { cand, header, thumb: hdThumb };
  }

  if (!bestCandidate) {
    return null;
  }

  let tail = '';
  try {
    tail = readGcodeTailChunk(bestCandidate.cand.filePath);
  } catch {
    // Non-fatal tail read error
  }
  const { weightGrams, lengthMeters } = extractFilamentStats(bestCandidate.header, tail);

  if (!bestCandidate.thumb && weightGrams === undefined && lengthMeters === undefined) {
    return null;
  }

  return {
    width: bestCandidate.thumb?.width ?? 0,
    height: bestCandidate.thumb?.height ?? 0,
    base64: bestCandidate.thumb?.base64 ?? '',
    mtimeMs: bestCandidate.cand.mtimeMs,
    weightGrams,
    lengthMeters,
  };
}
