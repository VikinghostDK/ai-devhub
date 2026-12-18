// The 17 ArtCraft "Craft" apps as built-in MCP entries. Each app ships its own MCP server in its command-line
// program; server/craft/update-craft.sh installs the signed releases to /opt/craft/<name> and links
// /opt/craft/<name>/cli to the current one. The arguments below come from each installed program's own help on
// the server (18 Dec 2026), not from the READMEs, which describe newer code:
//   - always the in-process engine without a window (--headless where the program has it), never --connect,
//     --bridge or --attach to a running app;
//   - where the program has read and write roots, both are the working folder (WORKDIR_ARG, filled in by the
//     limiter); where it has none (filmcraft, lightcraft, gridcraft, craft-anything), the server's own box is the
//     only lock: it shows the working folder (read-only in a read-only turn) and nothing else of the user's.
// No network, no download cache; renders and exports get 600 s per call.
import type { CatalogEntry } from './mcp-catalog.ts';
import { WORKDIR_ARG } from './mcp-limit.ts';

const W = WORKDIR_ARG;
const ROOTS = ['--automation-read-root', W, '--automation-write-root', W];
const USUAL = { memoryMB: 3072, cpus: 3, callSeconds: 125 };
const LONG = { memoryMB: 3072, cpus: 3, callSeconds: 600 };

function craft(name: string, title: string, description: string, args: string[], limits = USUAL): CatalogEntry {
  return {
    server: { name, command: `/opt/craft/${name}/cli`, args: ['mcp', ...args] },
    title, description,
    readOnly: [`/opt/craft/${name}`],
    network: false,
    workdir: true,
    optional: true,
    limits,
  };
}

export const CRAFT: readonly CatalogEntry[] = [
  craft('photocraft', 'PhotoCraft', 'A photo editor: edit, retouch and export images in the working folder.', ['--headless', ...ROOTS]),
  craft('vectorcraft', 'VectorCraft', 'A vector art tool: draw and edit illustrations, export SVG, PDF and images.', ['--headless', ...ROOTS]),
  craft('filmcraft', 'FilmCraft', 'A nonlinear video editor: cut sequences and export video.', [], LONG),
  craft('lightcraft', 'LightCraft', 'A non-destructive photo editor: develop and grade photos, export the results.', ['--headless']),
  craft('pdfcraft', 'PdfCraft', 'A PDF reader and editor: read, edit, combine, split and export PDF files.', ROOTS),
  craft('effectcraft', 'EffectCraft', 'A motion graphics and compositing tool: build compositions and render them.', ROOTS, LONG),
  craft('anicraft', 'AniCraft', 'A 2D animation editor: make animations and export them as video or images.', ROOTS, LONG),
  craft('designcraft', 'DesignCraft', 'A page and layout design editor: lay out pages and export PDF and images.', ROOTS),
  craft('figcraft', 'FigCraft', 'Interface design and prototyping: design screens and export them.', ['--headless', ...ROOTS]),
  craft('texturecraft', 'TextureCraft', 'A 3D texture painting workflow: paint textures on models and export them.', ['--headless', '--no-prefs', '--read-root', W, '--write-root', W]),
  craft('materialcraft', 'MaterialCraft', 'A node-based material designer: build materials and export their textures.', ['--headless', '--read-root', W, '--write-root', W]),
  craft('soundcraft', 'SoundCraft', 'A digital audio workstation: arrange, mix and export audio.', ROOTS, LONG),
  craft('wordcraft', 'WordCraft', 'A word processor: write and edit documents, export DOCX and PDF.', ['--headless', ...ROOTS]),
  craft('deckcraft', 'DeckCraft', 'Presentations and slide shows: make decks and export them.', ROOTS),
  craft('cadcraft', 'CADCraft', 'Computer-aided design and drafting: make and edit drawings.', ['--headless', ...ROOTS]),
  craft('gridcraft', 'GridCraft', 'A spreadsheet: make and edit workbooks, export XLSX, CSV and PDF.', []),
  craft('craft-anything', 'Craft Anything', 'Understand how any software works, and craft your own.', ['--restricted']),
];
