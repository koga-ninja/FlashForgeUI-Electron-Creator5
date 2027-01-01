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
}
