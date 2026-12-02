import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { AppConfig } from '../config.js';
import { createProject, rotateProjectApiKey } from '../services/projects.js';
import { validateCallbackUrl } from '../security/url.js';
import type { DeliveryWorker } from '../worker/delivery.js';

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function paginationMarkup(id: 'projects' | 'jobs', label: string): string {
  return `<nav class="pagination" aria-label="${label}">
    <span id="${id}-page" class="muted" aria-live="polite"></span>
    <div class="pagination-pages">
      <button id="${id}-prev" type="button" aria-label="Previous page" title="Previous page" disabled>‹</button>
      <div id="${id}-page-numbers" class="pagination-numbers"></div>
      <button id="${id}-next" type="button" aria-label="Next page" title="Next page" disabled>›</button>
    </div>
    <div class="pagination-size">
      <label for="${id}-limit">Rows per page</label>
      <select id="${id}-limit"><option>10</option><option>25</option><option>50</option><option>100</option></select>
    </div>
  </nav>`;
}

const GILROY_STYLES = `
  @font-face { font-family: Gilroy; src: url('/admin/fonts/light') format('opentype'); font-style: normal; font-weight: 300; font-display: swap; }
  @font-face { font-family: Gilroy; src: url('/admin/fonts/extra-bold') format('opentype'); font-style: normal; font-weight: 800; font-display: swap; }
`;

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>schedule-ms · Admin</title>
  <style>
    ${GILROY_STYLES}
    :root {
      color-scheme: dark;
      --bg: #191a2b;
      --surface: #24263c;
      --surface-2: #2e304c;
      --border: #393b55;
      --text: #f4f2ff;
      --muted: #a9aac4;
      --cyan: #9cdfea;
      --pink: #ff2a85;
      --violet: #a855f7;
      --green: #00ff9d;
      --amber: #ffb800;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Gilroy, 'Segoe UI Variable', 'Segoe UI', sans-serif;
      background: linear-gradient(142deg, #1a1b2d 42%, #22233a 100%);
      color: var(--text);
      line-height: 1.5;
      min-height: 100vh;
    }
    .shell { display: grid; grid-template-columns: 88px minmax(0, 1fr); min-height: 100vh; }
    .sidebar { position: sticky; top: 0; height: 100vh; background: #1b1c2e; border-right: 1px solid var(--border); display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 28px 8px; }
    .brand, .nav-icon { display: grid; place-items: center; }
    .brand { width: 44px; height: 44px; flex: 0 0 44px; margin-bottom: clamp(44px, 8dvh, 76px); }
    @media (max-height: 520px) { .brand { margin-bottom: 18px; } }
    .nav-link { width: 100%; padding: 8px 2px; border-radius: 10px; color: var(--muted); text-align: center; text-decoration: none; font-size: 11px; }
    .nav-icon { height: 25px; margin-bottom: 3px; }
    .nav-icon svg, .brand svg, .stat-icon svg { width: 20px; height: 20px; }
    .nav-icon svg { width: 23px; height: 23px; }
    .brand svg { width: 40px; height: 40px; }
    .nav-link { position: relative; }
    .nav-link:hover, .nav-link[aria-current] { background: #302b49; color: var(--text); }
    .nav-link[aria-current]::before { content: ''; position: absolute; left: -8px; top: 20%; bottom: 20%; width: 3px; border-radius: 0 4px 4px 0; background: #ffad36; }
    .nav-logout { width: 100%; margin-top: auto; padding: 8px 2px; color: var(--muted); text-align: center; font-size: 11px; }
    .container { width: 100%; max-width: 1480px; min-width: 0; margin: 0 auto; padding: clamp(20px, 3.6dvh, 34px) clamp(18px, 4vw, 60px) 20px; }
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      margin-bottom: 34px;
      flex-wrap: wrap;
    }
    .topbar h1 {
      margin: 0;
      min-height: 40px;
      font-size: clamp(22px, 2.2vw, 28px);
      font-weight: 400;
      letter-spacing: -0.02em;
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .topbar h1.overview-greeting { color: #dddde9; font-weight: 300; letter-spacing: -0.025em; gap: 18px; }
    .overview-avatar { width: 40px; height: 40px; flex: 0 0 auto; border-radius: 50%; object-fit: cover; object-position: center; }
    .topbar-controls { display: flex; align-items: center; gap: 12px; }
    .topbar-controls select, .pagination select, .analytics-chart select {
      appearance: none;
      border: 0;
      background: #18192b url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='m3.5 4.8 2.5-2.5 2.5 2.5m-5 2.4L6 9.7l2.5-2.5' fill='none' stroke='%23a9aac4' stroke-width='1.15' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") right 11px center / 12px 12px no-repeat;
      color: #bbbcd2;
      font: inherit;
      cursor: pointer;
    }
    .topbar-controls select {
      min-width: 145px;
      height: 36px;
      padding: 0 30px 0 12px;
      border-radius: 8px;
      font-size: 12px;
    }
    .topbar-controls select:focus-visible, .pagination select:focus-visible, .analytics-chart select:focus-visible { outline: 2px solid #a08bdc; outline-offset: 2px; }
    .topbar-controls button { width: 36px; height: 36px; padding: 0; display: grid; place-items: center; }
    #refresh-data { color: #fff; }
    #new-project { display: inline-flex; align-items: center; gap: 6px; height: 34px; padding-inline: 12px; color: #fff; font-weight: 300; }
    #new-project svg { width: 14px; height: 14px; }
    .topbar-controls svg { width: 17px; height: 17px; }
    .overview-title { margin: 0 0 22px; color: #9293a8; font-size: 19px; font-weight: 350; letter-spacing: -0.02em; }
    .stats {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 14px;
      margin-bottom: 24px;
    }
    .stat {
      background: linear-gradient(155deg, #27283f, #24263b);
      border-radius: 12px;
      padding: 23px 16px;
      min-height: 180px;
    }
    .stat-icon { width: 44px; height: 44px; display: grid; place-items: center; border-radius: 14px; margin-bottom: 25px; color: #fff; background: #993cb2; }
    .stat:nth-child(2) .stat-icon { background: #514599; }
    .stat:nth-child(3) .stat-icon { background: #fa8d73; }
    .stat:nth-child(4) .stat-icon { background: #7cdeeb; color: #223b55; }
    .stat-label { font-size: 12px; color: #d8d7e9; }
    .stat-val {
      font-size: 22px;
      font-weight: 500;
      margin-top: 4px;
      color: var(--text);
    }
    .card {
      background: var(--surface);
      border: 1px solid #2e3048;
      border-radius: 14px;
      padding: 22px;
      margin-bottom: 22px;
    }
    .card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 16px;
      gap: 12px;
    }
    .card h2 {
      margin: 0;
      font-size: 16px;
      font-weight: 550;
      letter-spacing: 0.01em;
    }
    .container:has([data-panel="overview"]:not([hidden])) { padding-bottom: clamp(12px, 2dvh, 24px); }
    [data-panel="overview"] { --overview-columns: minmax(0, 1.25fr) minmax(0, 1fr); --overview-column-gap: clamp(20px, 2.2vw, 32px); }
    .overview-grid { display: grid; grid-template-columns: var(--overview-columns); align-items: start; gap: var(--overview-column-gap); }
    .overview-grid .stats { margin: 0; }
    .overview-grid .card { margin: 0; }
    .analytics-chart { min-width: 0; }
    .analytics-chart > .card-header { margin-bottom: 10px; }
    .analytics-chart h3 { margin: 0; font-size: 15px; font-weight: 600; }
    .analytics-chart select { height: 30px; padding: 0 29px 0 10px; border-radius: 7px; font-size: 12px; }
    #analytics-created { height: 145px; }
    #analytics-delivered, #analytics-failed { height: 55px; margin-top: 8px; }
    .trend-plot { display: block; width: 100%; height: 100%; }
    .trend-plot text { fill: var(--muted); font-size: 10px; }
    .analytics-bottom { display: grid; grid-template-columns: var(--overview-columns); gap: var(--overview-column-gap); margin-top: clamp(20px, 4dvh, 40px); }
    .analytics-bottom h3 { margin: 0 0 14px; font-size: 15px; font-weight: 550; }
    .analytics-projects, .analytics-status, .analytics-sparks { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .analytics-projects { gap: 12px 20px; }
    .analytics-project, .analytics-spark, .analytics-status > div { border-radius: 13px; padding: 14px; min-width: 0; }
    .analytics-status > div, .analytics-spark { background: linear-gradient(125deg, #282a44, #25263d); }
    .analytics-project { min-height: 126px; padding: 14px 14px 12px; display: grid; grid-template-columns: minmax(0, 1fr) 66px; grid-template-rows: 1fr auto; align-items: start; column-gap: 8px; }
    .analytics-project--featured { background: #282d49; }
    .analytics-project h4 { margin: 0 0 5px; color: #fff; font-size: 15px; line-height: 1.3; font-weight: 500; }
    .analytics-project p { margin: 0; color: #9295ae; font-size: 11px; line-height: 1.45; max-width: 26ch; }
    .analytics-illustration { display: block; width: 66px; height: 62px; justify-self: end; }
    .analytics-project-bottom, .analytics-status > div, .spark-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .analytics-project-bottom { grid-column: 1 / -1; margin-top: 7px; min-height: 29px; flex-wrap: wrap; }
    .analytics-project-bottom .muted { color: #9295ae; font-size: 12px; }
    .analytics-project-bottom strong { color: #fff; font-weight: 600; font-size: 16px; }
    .analytics-project-bottom a { display: inline-grid; place-items: center; min-width: 88px; min-height: 29px; padding: 3px 10px; border: 1px solid #b4b5c9; border-radius: 9px; background: #25263b; color: #9295ae; text-decoration: none; font-size: 11px; font-weight: 350; }
    .analytics-project-bottom a:hover { background: #303149; color: #c7c9d9; }
    .analytics-project--featured .analytics-project-bottom a { background: #fe971a; color: #fff8ec; border-color: transparent; }
    .analytics-project--featured .analytics-project-bottom a:hover { background: #eb8510; }
    .analytics-status-icon { width: 24px; height: 20px; display: grid; place-items: center; flex: none; color: #a39ebd; }
    .analytics-status-icon svg { width: 17px; height: 17px; }
    .analytics-status > div { justify-content: flex-start; font-size: 12px; }
    .analytics-status > div strong { margin-left: auto; font-weight: 550; }
    .analytics-delivery { display: grid; grid-template-rows: auto auto minmax(0, 1fr); min-width: 0; }
    .analytics-sparks { margin-top: 16px; }
    .analytics-spark { display: flex; flex-direction: column; justify-content: space-between; }
    .spark-heading { font-size: 12px; }
    .spark-heading strong { font-size: 15px; font-weight: 550; }
    .chart-empty { fill: #b1aec8; font-size: 11px; }
    .project-dialog { width: min(480px, calc(100% - 28px)); max-height: calc(100dvh - 32px); padding: 28px; color: var(--text); border: 1px solid #454664; border-radius: 20px; background: linear-gradient(145deg, #292943, #222339); box-shadow: 0 28px 90px #10101ccb; }
    .project-dialog::backdrop { background: #111221ba; backdrop-filter: blur(4px); }
    .project-dialog h2 { margin: 0; font-size: 23px; font-weight: 650; }
    .project-dialog .card-header { margin-bottom: 24px; }
    .project-fields { display: grid; gap: 16px; }
    .project-dialog .field-hint { display: block; color: var(--muted); font-size: 12px; margin-top: 6px; }
    .form-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 10px; margin-top: 22px; }
    .project-dialog .form-actions button { color: #fff; font-weight: 300; }
    .confirm-dialog { width: min(420px, calc(100% - 28px)); }
    .confirm-icon { display: grid; place-items: center; width: 42px; height: 42px; border-radius: 13px; margin-bottom: 14px; background: #403351; color: #ffb86c; }
    .confirm-icon svg { width: 21px; height: 21px; }
    .confirm-dialog[data-danger] .confirm-icon { background: #4d3048; color: #ff9db9; }
    .confirm-description { margin: 10px 0 0; color: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
    .confirm-description strong { color: var(--text); }
    .confirm-dialog[data-danger] .confirm-accept { background: #ff91b0; }
    #secret-result { margin-bottom: 18px; }
    @media (max-width: 1180px) {
      .overview-grid, .analytics-bottom { grid-template-columns: minmax(0, 1fr); }
    }
    @media (max-width: 700px) {
      .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (min-width: 1181px) and (max-height: 760px) {
      .container:has([data-panel="overview"]:not([hidden])) .topbar { margin-bottom: 23px; }
      .overview-title { margin-bottom: 16px; }
      .overview-grid .stat { min-height: 158px; padding-block: 17px; }
      .overview-grid .stat-icon { margin-bottom: 17px; }
      #analytics-created { height: 124px; }
      .analytics-project { min-height: 116px; padding-block: 10px; }
      .analytics-status > div, .analytics-spark { padding-block: 10px; }
      .analytics-sparks { margin-top: 12px; }
    }
    @media (max-width: 420px) {
      .analytics-projects { grid-template-columns: 1fr; }
    }
    @media (max-width: 580px) {
      .shell { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
      .sidebar { height: auto; z-index: 1; flex-direction: row; gap: 4px; padding: 7px 12px; border: 0; border-bottom: 1px solid var(--border); }
      .brand { display: none; }
      .nav-logout { margin-top: 0; }
      .nav-link[aria-current]::before { left: 33%; right: 33%; top: auto; bottom: 0; width: auto; height: 2px; border-radius: 4px 4px 0 0; }
      .container { padding-top: 12px; }
      .topbar { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
      .topbar h1.overview-greeting { gap: 10px; }
      .topbar h1 { min-height: 32px; }
      .overview-greeting #section-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .overview-avatar { width: 32px; height: 32px; }
      .topbar-controls { gap: 8px; }
      .topbar-controls select { width: 125px; min-width: 0; }
      .card, .stat { padding: 14px; }
    }
    label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 6px; font-weight: 500; }
    input {
      width: 100%;
      font-family: inherit;
      height: 40px;
      padding: 0 12px;
      border-radius: 9px;
      border: 1px solid #454664;
      background: #1b1c30;
      color: var(--text);
      font-size: 13px;
      outline: none;
      transition: border-color 0.2s, box-shadow 0.2s;
    }
    input:focus {
      border-color: #a08bdc;
      box-shadow: 0 0 0 3px #a08bdc28;
    }
    button {
      height: 40px;
      padding: 0 18px;
      border-radius: 8px;
      border: 0;
      cursor: pointer;
      font-family: inherit;
      font-weight: 550;
      font-size: 13px;
      background: linear-gradient(135deg, #fb967a, #ff795f);
      color: #24182a;
      transition: transform 0.1s, box-shadow 0.2s, filter 0.2s;
      white-space: nowrap;
    }
    button:hover {
      filter: brightness(1.1);
    }
    button:active { transform: translateY(1px); }
    button.sm { height: 30px; padding: 0 11px; font-size: 12px; border-radius: 6px; }
    button.secondary {
      background: transparent;
      color: var(--text);
      border: 1px solid #72738e;
      box-shadow: none;
    }
    button.secondary:hover {
      border-color: #ae9bd9;
      background: #37344f;
    }
    button.danger {
      background: rgba(255, 42, 133, 0.14);
      color: #ff7ab8;
      border: 1px solid rgba(255, 42, 133, 0.45);
      box-shadow: none;
    }
    button.danger:hover {
      background: rgba(255, 42, 133, 0.25);
      box-shadow: 0 0 14px rgba(255, 42, 133, 0.35);
    }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td {
      text-align: left;
      padding: 12px 10px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      vertical-align: middle;
    }
    th {
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    tbody tr:hover { background: rgba(0, 240, 255, 0.03); }
    tbody tr:last-child td { border-bottom: 0; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      white-space: nowrap;
    }
    .badge.ok {
      background: rgba(0, 255, 157, 0.12);
      color: var(--green);
      border: 1px solid rgba(0, 255, 157, 0.35);
      box-shadow: 0 0 10px rgba(0, 255, 157, 0.15);
    }
    .badge.off {
      background: rgba(255, 42, 133, 0.12);
      color: #ff6aa8;
      border: 1px solid rgba(255, 42, 133, 0.35);
    }
    .badge.warn {
      background: rgba(255, 184, 0, 0.12);
      color: var(--amber);
      border: 1px solid rgba(255, 184, 0, 0.35);
    }
    .tag {
      display: inline-block;
      background: rgba(168, 85, 247, 0.12);
      border: 1px solid rgba(168, 85, 247, 0.35);
      color: #d8b4fe;
      padding: 2px 8px;
      border-radius: 6px;
      font-family: ui-monospace, monospace;
      font-size: 11px;
      margin: 2px 4px 2px 0;
    }
    .secret-box {
      background: rgba(0, 255, 157, 0.05);
      border: 1px solid rgba(0, 255, 157, 0.45);
      box-shadow: 0 0 20px rgba(0, 255, 157, 0.1);
      border-radius: 10px;
      padding: 16px;
      margin-top: 16px;
      font-size: 13px;
    }
    .secret-line {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: rgba(5, 8, 16, 0.8);
      border: 1px solid rgba(255, 255, 255, 0.08);
      padding: 8px 10px;
      border-radius: 6px;
      margin-top: 8px;
      font-family: ui-monospace, monospace;
      font-size: 12px;
      word-break: break-all;
    }
    .actions { display: flex; gap: 6px; }
    button.icon-button {
      display: inline-grid;
      place-items: center;
      width: 32px;
      height: 32px;
      flex: 0 0 32px;
      padding: 0;
      border-radius: 50%;
    }
    .icon-button svg { width: 16px; height: 16px; }
    .icon-button:focus-visible { outline: 2px solid var(--cyan); outline-offset: 2px; }
    .container:has(.table-panel:not([hidden])) { height: 100dvh; display: flex; flex-direction: column; }
    .container:has(.table-panel:not([hidden])) .topbar { flex: none; margin-bottom: 16px; }
    .toast { position: fixed; top: 18px; right: 18px; z-index: 10; max-width: min(340px, calc(100vw - 36px)); padding: 12px 16px; border-radius: 12px; background: #302a43; color: #ffd3e0; box-shadow: 0 8px 28px #100e20a0; font-size: 14px; overflow-wrap: anywhere; }
    .toast.success { background: #283748; color: #b6f3d8; }
    .toast.warning { background: #3c3440; color: #ffe09d; }
    .toast.info { background: #29344d; color: #c6ddff; }
    .toast:not([hidden]) { display: flex; align-items: center; gap: 10px; animation: toast-in 160ms ease-out; }
    .toast svg { width: 19px; height: 19px; flex: 0 0 auto; }
    @keyframes toast-in { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: translateY(0); } }
    @media (prefers-reduced-motion: reduce) { .toast:not([hidden]) { animation: none; } }
    .table-panel:not([hidden]), .table-card { display: flex; flex-direction: column; min-height: 0; }
    .table-card { margin-bottom: 0; padding: 14px 18px 0; }
    .table-card .card-header { margin-bottom: 10px; flex-wrap: wrap; gap: 5px 14px; }
    .table-card :is(h2, th, td strong, .badge, .pagination button) { font-weight: 300; }
    #jobs-fixture-notice { margin: 0; font-size: 12px; }
    .table-card .table-wrap { overflow: auto; }
    .table-card th { position: sticky; top: 0; z-index: 1; background: var(--surface); }
    .table-card td, .table-card th { padding: 5px 10px; white-space: nowrap; }
    .table-card .badge, .table-card .tag { margin: 0 3px 0 0; padding-block: 2px; }
    [data-panel="projects"] .table-card { border: 0; padding: 18px 20px 4px; }
    .table-card th { padding-block: 10px; border-bottom: 0; }
    .table-card tbody td { padding-block: 10px; border-bottom: 0; }
    .table-card tbody tr:nth-child(odd) { background: #292b43; }
    .table-card tbody tr:hover { background: #2e304a; }
    .table-card tbody td:first-child { border-radius: 8px 0 0 8px; }
    .table-card tbody td:last-child { border-radius: 0 8px 8px 0; }
    @media (max-height: 700px) {
      [data-panel="jobs"] .table-card tbody td { padding-block: 5px; }
    }
    [data-panel="projects"] .actions .secondary { border-color: transparent; background: #343650; }
    [data-panel="projects"] .actions .secondary:hover { background: #42395c; }
    [data-panel="projects"] .actions .danger { border-color: transparent; }
    [data-panel="projects"] .pagination { border-top: 0; padding-top: 14px; }
    .pagination { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: 8px 12px; flex: none; padding: 10px 0; border-top: 1px solid var(--border); font-size: 12px; }
    .pagination-pages, .pagination-numbers, .pagination-size { display: flex; align-items: center; gap: 4px; }
    .pagination-size { justify-self: end; gap: 7px; }
    .pagination-size label { margin: 0; white-space: nowrap; }
    .pagination select { height: 30px; padding: 0 29px 0 10px; border-radius: 7px; }
    .pagination button { min-width: 28px; height: 28px; padding: 0 5px; border: 1px solid transparent; border-radius: 7px; background: transparent; color: var(--muted); font-size: 12px; }
    .pagination button:hover:not(:disabled), .pagination button[aria-current] { background: #393251; border-color: #635381; color: var(--text); }
    .pagination button:disabled { opacity: 0.4; cursor: default; }
    .pagination-gap { color: var(--muted); text-align: center; min-width: 14px; }
    @media (max-width: 760px) {
      .pagination { grid-template-columns: 1fr auto; }
      .pagination-pages { grid-column: 1 / -1; grid-row: 2; justify-self: center; }
    }
    @media (max-width: 580px) {
      .shell:has(.table-panel:not([hidden])) { height: 100dvh; }
      .container:has(.table-panel:not([hidden])) { height: auto; min-height: 0; padding-bottom: 12px; }
      .table-card { padding-inline: 10px; }
      [data-panel="projects"] .table-card { padding-inline: 10px; }
    }
    .mono { font-family: ui-monospace, monospace; font-size: 12px; }
    .muted { color: var(--muted); }
  </style>
</head>
<body>
  <div class="shell">
  <nav class="sidebar" aria-label="Admin navigation">
    <span class="brand" data-nav-icon="brand" title="Webhook Scheduler"></span>
    <a class="nav-link" data-section="overview" href="#overview" aria-current="page"><span class="nav-icon" data-nav-icon="overview"></span>Overview</a>
    <a class="nav-link" data-section="projects" href="#projects"><span class="nav-icon" data-nav-icon="projects"></span>Projects</a>
    <a class="nav-link" data-section="jobs" href="#jobs"><span class="nav-icon" data-nav-icon="jobs"></span>Jobs</a>
    <a class="nav-link" href="/admin/docs"><span class="nav-icon" data-nav-icon="docs"></span>API</a>
    <span class="nav-logout" aria-hidden="true"><span class="nav-icon" data-nav-icon="logout"></span>Sign out</span>
  </nav>
  <main class="container">
    <header class="topbar">
      <h1 id="section-title" class="overview-greeting"><img id="overview-avatar" class="overview-avatar" alt="" width="40" height="40"><span id="section-name">Welcome, sir!</span></h1>
      <div class="topbar-controls">
        <select id="project-status-filter" aria-label="Project status" hidden>
          <option value="all">All projects</option>
          <option value="active">Active</option>
          <option value="disabled">Disabled</option>
        </select>
        <button id="refresh-data" type="button" data-icon="refresh" title="Refresh data" aria-label="Refresh data"></button>
      </div>
    </header>
    <div id="admin-toast" class="toast" role="alert" hidden></div>
    <dialog id="confirm-dialog" class="project-dialog confirm-dialog" aria-labelledby="confirm-title" aria-describedby="confirm-description">
      <form method="dialog">
        <div id="confirm-icon" class="confirm-icon"></div>
        <h2 id="confirm-title"></h2>
        <p id="confirm-description" class="confirm-description"><strong id="confirm-project-name"></strong><br><span id="confirm-detail"></span></p>
        <div class="form-actions">
          <button type="submit" class="secondary" value="cancel" autofocus>Cancel</button>
          <button id="confirm-accept" class="confirm-accept" type="submit" value="confirm"></button>
        </div>
      </form>
    </dialog>

    <section data-panel="overview" aria-labelledby="section-title">
    <h2 class="overview-title">Stats &amp; Analytics</h2>
    <div class="overview-grid">
    <div class="stats">
      <div class="stat"><div class="stat-icon" data-icon="bolt"></div><div class="stat-label">Total projects</div><div class="stat-val" id="stat-projects">—</div></div>
      <div class="stat"><div class="stat-icon" data-icon="activity"></div><div class="stat-label">Active projects</div><div class="stat-val" id="stat-active">—</div></div>
      <div class="stat"><div class="stat-icon" data-icon="clock"></div><div class="stat-label">Pending jobs</div><div class="stat-val" id="stat-pending">—</div></div>
      <div class="stat"><div class="stat-icon" data-icon="docs"></div><div class="stat-label">Total jobs</div><div class="stat-val" id="stat-total">—</div></div>
    </div>
    <div class="analytics-chart">
      <div class="card-header">
        <h3>New jobs by day</h3>
        <select id="analytics-days" aria-label="Analytics period"><option value="7">7 days</option><option value="14" selected>14 days</option><option value="30">30 days</option></select>
      </div>
      <div id="analytics-created"></div>
    </div>
    </div>
    <div class="analytics-bottom">
      <div>
        <h3>Webhook Management</h3>
        <div id="analytics-projects" class="analytics-projects"></div>
      </div>
      <div class="analytics-delivery">
        <h3>Job Status</h3>
        <div id="analytics-status" class="analytics-status"></div>
        <div class="analytics-sparks">
          <div class="analytics-spark"><div class="spark-heading"><span>Delivered in period</span><strong id="analytics-delivered-total">—</strong></div><div id="analytics-delivered"></div></div>
          <div class="analytics-spark"><div class="spark-heading"><span>Failed in period</span><strong id="analytics-failed-total">—</strong></div><div id="analytics-failed"></div></div>
        </div>
      </div>
    </div>
    </section>

    <section class="table-panel" data-panel="projects" aria-labelledby="section-title" hidden>
    <dialog id="project-dialog" class="project-dialog" aria-labelledby="project-form-title">
      <div class="card-header"><h2 id="project-form-title">New Project</h2></div>
      <form id="create-form">
        <div class="project-fields">
          <div>
            <label for="project-name">Project name</label>
            <input id="project-name" name="name" placeholder="steply" required autofocus />
          </div>
          <div>
            <label for="project-url">Callback URL (HTTPS)</label>
            <input id="project-url" name="callbackUrl" type="url" placeholder="https://steply.example.com/webhooks" required />
          </div>
          <div>
            <label for="project-types">Allowed job types</label>
            <input id="project-types" name="allowedTypes" aria-describedby="project-types-hint" placeholder="steply.timer, steply.reminder" required />
            <span id="project-types-hint" class="field-hint">Separate types with commas.</span>
          </div>
        </div>
        <div id="project-dialog-toast" class="toast" role="alert" hidden></div>
        <div class="form-actions">
          <button type="button" id="cancel-edit" class="secondary">Cancel</button>
          <button type="submit" id="project-submit">Create project</button>
        </div>
      </form>
    </dialog>

    <div class="card table-card">
      <div class="card-header"><h2>Project List</h2><button type="button" id="new-project"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true"><path d="M8 3.5v9m-4.5-4.5h9"/></svg>New Project</button></div>
      <div id="secret-result" class="secret-box" style="display:none;"></div>
      <div id="projects-table-wrap" class="table-wrap" tabindex="0" aria-label="Projects table">
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th>Callback URL</th>
              <th>Allowed types</th>
              <th>Status</th>
              <th>Queue</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody id="projects-body"></tbody>
        </table>
      </div>
      ${paginationMarkup('projects', 'Project pages')}
    </div>

    </section>
    <section class="table-panel" data-panel="jobs" aria-labelledby="section-title" hidden>
    <div class="card table-card">
      <div class="card-header"><h2>Recent Jobs</h2><p id="jobs-fixture-notice" class="muted" hidden>Preview · 100 sample jobs</p></div>
      <div id="jobs-table-wrap" class="table-wrap" tabindex="0" aria-label="Jobs table">
        <table>
          <thead>
            <tr>
              <th>Job ID</th>
              <th>Project</th>
              <th>Type</th>
              <th>Status</th>
              <th>Attempts</th>
              <th>run_at (UTC)</th>
            </tr>
          </thead>
          <tbody id="jobs-body"></tbody>
        </table>
      </div>
      ${paginationMarkup('jobs', 'Job pages')}
    </div>
    </section>
  </main>
  </div>

  <script>
    const projectForm = document.getElementById('create-form');
    const projectDialog = document.getElementById('project-dialog');
    const confirmDialog = document.getElementById('confirm-dialog');
    const projectSubmit = document.getElementById('project-submit');
    const cancelEdit = document.getElementById('cancel-edit');
    const projectStatusFilter = document.getElementById('project-status-filter');
    const projectsLimit = document.getElementById('projects-limit');
    const projectsPrev = document.getElementById('projects-prev');
    const projectsNext = document.getElementById('projects-next');
    const projectsPageNumbers = document.getElementById('projects-page-numbers');
    let projectsPage = 1;
    let editingId = null;
    let projects = [];
    const jobsLimit = document.getElementById('jobs-limit');
    const jobsPrev = document.getElementById('jobs-prev');
    const jobsNext = document.getElementById('jobs-next');
    const jobsPageNumbers = document.getElementById('jobs-page-numbers');
    let jobsPage = 1;
    let jobsLastPage = 1;
    let jobsRequest = 0;
    let analyticsRequest = 0;
    let lastAnalyticsDays = [];
    const analyticsDays = document.getElementById('analytics-days');
    const fixtureJobs = new URLSearchParams(location.search).get('fixtures') === 'jobs'
      ? Array.from({ length: 100 }, (_, index) => {
          const project = ['Steply', 'Deep Memorise', 'Daily Digest'][index % 3];
          const status = ['pending', 'delivered', 'delivered', 'running', 'failed', 'cancelled', 'delivered'][index % 7];
          return {
            id: (index + 1).toString(16).padStart(8, '0') + '-0000-4000-8000-000000000000',
            project_name: project,
            type: ['steply.timer', 'memory.reminder', 'digest.send'][index % 3],
            status,
            attempt_count: { pending: 0, delivered: 1, running: 2, failed: 5, cancelled: 0 }[status],
            max_attempts: 5,
            run_at: new Date(Date.now() - index * 420000).toISOString(),
          };
        })
      : null;
    document.getElementById('jobs-fixture-notice').hidden = !fixtureJobs;

    const icons = {
      bolt: '<path d="m13 2-9 12h7l-1 8 10-12h-7z"/>',
      activity: '<path d="M3 12h4l3-6 4 12 3-6h4"/>',
      refresh: '<path d="M20 7v5h-5M4 17v-5h5M5.5 9a7 7 0 0 1 12-2L20 12M4 12l2.5 5a7 7 0 0 0 12-2"/>',
      check: '<path d="m5 12 4 4L19 6"/>',
      alert: '<path d="M12 8v4m0 4h.01M3 19l9-15 9 15z"/>',
      folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
      clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
      docs: '<path d="M6 3h9l4 4v14H6zM14 3v5h5M9 12h7m-7 4h7"/>',
      pause: '<path d="M9 5H6v14h3zM18 5h-3v14h3z"/>',
      play: '<path d="m8 5 12 7-12 7z"/>',
      key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8m-2 2 3 3m-6 0 3 3"/>',
      edit: '<path d="m14 6 4 4M4 20l4-1 12-12a2.8 2.8 0 0 0-4-4L4 15z"/>',
      trash: '<path d="M3 6h18M9 6V3h6v3m4 0-1 15H6L5 6m5 4v7m4-7v7"/>',
    };

    function actionIcon(name) {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icons[name] + '</svg>';
    }

    function confirmProjectAction({ name, title, detail, label, icon, danger = false }) {
      if (confirmDialog.open) return Promise.resolve(false);
      confirmDialog.toggleAttribute('data-danger', danger);
      document.getElementById('confirm-icon').innerHTML = actionIcon(icon);
      document.getElementById('confirm-title').textContent = title;
      document.getElementById('confirm-project-name').textContent = name;
      document.getElementById('confirm-detail').textContent = detail;
      document.getElementById('confirm-accept').textContent = label;
      return new Promise(resolve => {
        const events = new AbortController();
        const finish = accepted => {
          events.abort();
          confirmDialog.close();
          resolve(accepted);
        };
        confirmDialog.addEventListener('submit', event => {
          event.preventDefault();
          finish(event.submitter?.value === 'confirm');
        }, { signal: events.signal });
        confirmDialog.addEventListener('cancel', event => {
          event.preventDefault();
          finish(false);
        }, { signal: events.signal });
        confirmDialog.showModal();
      });
    }

    const overviewArt = {
      projects: '<rect x="17" y="7" width="28" height="32" rx="5" fill="#6553ab"/><rect x="21" y="11" width="20" height="8" rx="2" fill="#8b73d0"/><path d="M24 24h3m4 0h7m-14 6h3m4 0h7m-14 6h3m4 0h7" stroke="#ffad36" stroke-width="2.6" stroke-linecap="round"/><path d="M45 11a5 5 0 0 1 5 5v5h-5z" fill="#ffad36"/>',
      queue: '<path d="M13 30l14-10 17 6-14 10z" fill="#8d72d6"/><path d="M13 30v6l17 7 14-11v-6L30 36z" fill="#52438c"/><circle cx="40" cy="17" r="13" fill="#6c55b4"/><circle cx="40" cy="17" r="9" fill="none" stroke="#ffad36" stroke-width="2.5"/><path d="M40 11v6l4 2" fill="none" stroke="#ffe0a2" stroke-width="2.3" stroke-linecap="round"/>',
      api: '<rect x="12" y="9" width="41" height="28" rx="5" fill="#6553ab"/><path d="M12 17h41" stroke="#8d72d6" stroke-width="2"/><circle cx="18" cy="13" r="1.5" fill="#ffad36"/><circle cx="23" cy="13" r="1.5" fill="#ffad36"/><path d="m25 22-5 5 5 5m15-10 5 5-5 5m-6-12-4 14" fill="none" stroke="#ffad36" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>',
      create: '<g transform="rotate(38 32 25)"><path d="M24 24c-4 2-6 6-6 11l8-4zm16 0c4 2 6 6 6 11l-8-4z" fill="#ffad36"/><path d="M32 5c-5 4-9 10-9 18 0 5 2 8 5 11h8c3-3 5-6 5-11 0-8-4-14-9-18z" fill="#795ec4"/><path d="M32 5v29h4c3-3 5-6 5-11 0-8-4-14-9-18z" fill="#6553ab"/><circle cx="32" cy="19" r="4" fill="#ffbe55"/><path d="M32 46c-3-3-5-7-3-10h6c2 3 0 7-3 10z" fill="#ffad36"/><path d="M32 42c-1.5-1.8-2-3.2-1-5h2c1 1.8.5 3.2-1 5z" fill="#ffe09a"/></g>',
    };

    function renderOverviewCards() {
      const active = projects.filter(project => project.enabled).length;
      const pending = projects.reduce((sum, project) => sum + project.pending_jobs, 0);
      const types = new Set(projects.flatMap(project => project.allowed_types)).size;
      const cards = [
        ['projects', 'Projects', 'Manage webhook settings and API keys', active, 'Active', '#projects', 'View projects'],
        ['queue', 'Job Queue', 'Track schedules and delivery status', pending, 'Pending', '#jobs', 'View jobs'],
        ['api', 'API Documentation', 'Schedule jobs and verify signatures', types, 'Job types', '/admin/docs', 'Read docs'],
        ['create', 'New Project', 'Connect a new webhook endpoint', null, '', '#projects', 'Create'],
      ];
      document.getElementById('analytics-projects').innerHTML = cards.map(([icon, title, description, total, unit, href, label]) => \`
        <article class="analytics-project\${icon === 'create' ? ' analytics-project--featured' : ''}">
          <div><h4>\${title}</h4><p>\${description}</p></div>
          <svg class="analytics-illustration" viewBox="0 0 64 60" aria-hidden="true">
            <ellipse cx="32" cy="50" rx="23" ry="6" fill="none" stroke="#4e4677"/>
            <ellipse cx="32" cy="50" rx="16" ry="4" fill="none" stroke="#7565a5"/>
            <ellipse cx="32" cy="50" rx="9" ry="2" fill="none" stroke="#a290ce"/>
            \${overviewArt[icon]}
          </svg>
          <div class="analytics-project-bottom">
            <span class="muted">\${total === null ? '' : unit + ' · <strong>' + total + '</strong>'}</span>
            <a href="\${href}"\${icon === 'create' ? ' data-new-project' : ''}>\${label}</a>
          </div>
        </article>
      \`).join('');
    }

    document.querySelectorAll('[data-icon]').forEach(element => {
      element.innerHTML = actionIcon(element.dataset.icon);
    });

    const navIcons = {
      brand: '<path fill="#554387" d="M8 2.5h8A5.5 5.5 0 0 1 21.5 8v8a5.5 5.5 0 0 1-5.5 5.5H8A5.5 5.5 0 0 1 2.5 16V8A5.5 5.5 0 0 1 8 2.5z"/><path d="M9 7h5a3 3 0 0 1 3 3v3m-2 4h-5a3 3 0 0 1-3-3v-3" fill="none" stroke="#a28bdc" stroke-width="1.6" stroke-linecap="round"/><circle cx="7" cy="9" r="1.7" fill="#ffb23c"/><circle cx="17" cy="15" r="1.7" fill="#ffb23c"/><circle cx="12" cy="12" r="4.1" fill="#ffad36"/><path d="M12 9.8V12l1.5 1" fill="none" stroke="#48366b" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>',
      overview: '<path fill="#6756a4" d="M2 14a10 10 0 1 1 20 0v3a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3z"/><path fill="#493c7c" d="M2 16h20v1a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3z"/><path fill="#ffad36" d="m10 13 6-4-3 6a2 2 0 1 1-3-2z"/>',
      projects: '<rect x="2.5" y="2.5" width="8.5" height="8.5" rx="3" fill="#7160b5"/><rect x="13" y="2.5" width="8.5" height="8.5" rx="3" fill="#ffad36"/><rect x="2.5" y="13" width="8.5" height="8.5" rx="3" fill="#59488f"/><rect x="13" y="13" width="8.5" height="8.5" rx="3" fill="#7160b5"/>',
      jobs: '<circle cx="12" cy="12" r="9.8" fill="#6756a4"/><path fill="#514388" d="M21.8 12a9.8 9.8 0 0 1-19.6 0 9.8 9.8 0 0 0 19.6 0z"/><path d="M12 6.8v5.5l4 2.3" fill="none" stroke="#ffad36" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="19" cy="5" r="2.5" fill="#ffad36"/>',
      docs: '<path fill="#6756a4" d="M5 2h9l5 5v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><path fill="#ffad36" d="M14 2v4a1 1 0 0 0 1 1h4z"/><path d="m9 11-3 3 3 3m4-6 3 3-3 3" fill="none" stroke="#ffc665" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
      logout: '<path d="M7.2 6.2a7.5 7.5 0 1 0 9.6 0" fill="none" stroke="#8871c8" stroke-width="2.5" stroke-linecap="round"/><path d="M12 3v8" stroke="#ffad36" stroke-width="2.5" stroke-linecap="round"/>',
    };
    document.querySelectorAll('[data-nav-icon]').forEach(element => {
      element.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + navIcons[element.dataset.navIcon] + '</svg>';
    });

    function showSection() {
      const links = [...document.querySelectorAll('[data-section]')];
      const active = links.find(link => link.hash === location.hash) || links[0];
      links.forEach(link => {
        if (link === active) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      });
      document.querySelectorAll('[data-panel]').forEach(panel => {
        panel.hidden = panel.dataset.panel !== active.dataset.section;
      });
      const overview = active.dataset.section === 'overview';
      document.getElementById('section-title').classList.toggle('overview-greeting', overview);
      const avatar = document.getElementById('overview-avatar');
      avatar.hidden = !overview;
      if (overview && !avatar.hasAttribute('src')) avatar.src = '/admin/avatar';
      document.getElementById('section-name').textContent = overview ? 'Welcome, sir!' : active.textContent.trim();
      projectStatusFilter.hidden = active.dataset.section !== 'projects';
    }

    window.addEventListener('hashchange', showSection);
    showSection();

    function escapeHtml(value) {
      const element = document.createElement('span');
      element.textContent = value;
      return element.innerHTML;
    }

    function resetProjectForm() {
      editingId = null;
      projectForm.reset();
      document.getElementById('project-form-title').textContent = 'New Project';
      projectSubmit.textContent = 'Create project';
      document.getElementById('project-dialog-toast').hidden = true;
    }

    document.getElementById('new-project').addEventListener('click', () => {
      resetProjectForm();
      projectDialog.showModal();
    });
    cancelEdit.addEventListener('click', () => projectDialog.close());
    projectDialog.addEventListener('cancel', event => {
      if (projectSubmit.disabled) event.preventDefault();
    });

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        showToast('Copied to clipboard.', 'info');
      } catch {
        showToast('Could not copy to clipboard.', 'error');
      }
    }

    function showSecret(title, apiKey, webhookSecret) {
      const box = document.getElementById('secret-result');
      box.style.display = 'block';
      box.innerHTML = '<strong>' + escapeHtml(title) + '</strong> <span class="muted">(save these credentials now)</span>'
        + '<div class="secret-line"><span>API Key: ' + apiKey + '</span><button class="sm secondary" onclick="copyText(\\'' + apiKey + '\\')">Copy</button></div>'
        + (webhookSecret ? '<div class="secret-line"><span>Webhook Secret: ' + webhookSecret + '</span><button class="sm secondary" onclick="copyText(\\'' + webhookSecret + '\\')">Copy</button></div>' : '');
    }

    let toastTimer;
    let activeToast;
    const toastIcons = {
      success: '<circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5 5.5-5.5"/>',
      error: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/>',
      warning: '<path d="M10.5 4.7a1.7 1.7 0 0 1 3 0l7 12A1.7 1.7 0 0 1 19 19H5a1.7 1.7 0 0 1-1.5-2.3zM12 9v4m0 3h.01"/>',
      info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
    };

    function showToast(message, tone = 'success') {
      const toast = document.getElementById(projectDialog.open ? 'project-dialog-toast' : 'admin-toast');
      if (activeToast === toast && !toast.hidden && toast.textContent === message && toast.dataset.tone === tone) return;
      clearTimeout(toastTimer);
      if (activeToast && activeToast !== toast) activeToast.hidden = true;
      activeToast = toast;
      toast.dataset.tone = tone;
      toast.className = 'toast ' + tone;
      toast.setAttribute('role', tone === 'error' || tone === 'warning' ? 'alert' : 'status');
      toast.hidden = false;
      toast.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + toastIcons[tone] + '</svg><span></span>';
      toast.lastElementChild.textContent = message;
      toastTimer = setTimeout(() => {
        toast.hidden = true;
        toast.textContent = '';
      }, 3500);
    }

    function showError(error, networkMessage = 'Could not load data. Try refreshing.') {
      const tone = error.status === 409 || error.status === 429 ? 'warning' : 'error';
      showToast(error instanceof TypeError ? networkMessage : error.message, tone);
    }

    async function api(url, opts) {
      const res = await fetch(url, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data.error || ('HTTP ' + res.status)), { status: res.status });
      return data;
    }

    async function loadProjects() {
      const data = await api('/admin/api/projects');
      projects = data.projects || [];
      document.getElementById('stat-projects').textContent = projects.length;
      document.getElementById('stat-active').textContent = projects.filter(p => p.enabled).length;
      document.getElementById('stat-pending').textContent = projects.reduce((s, p) => s + p.pending_jobs, 0);
      document.getElementById('stat-total').textContent = projects.reduce((s, p) => s + p.total_jobs, 0);

      renderOverviewCards();

      renderProjects();
    }

    document.getElementById('analytics-projects').addEventListener('click', event => {
      const link = event.target.closest('[data-new-project]');
      if (!link) return;
      event.preventDefault();
      location.hash = link.hash;
      showSection();
      document.getElementById('new-project').click();
    });

    function renderTrend(id, days, key, label, color, showAxes = false) {
      const chart = document.getElementById(id);
      const width = Math.max(chart.clientWidth, showAxes ? 240 : 100);
      const height = chart.clientHeight || (showAxes ? 145 : 55);
      const left = showAxes ? 30 : 3;
      const right = width - 6;
      const top = 9;
      const bottom = height - (showAxes ? 23 : 5);
      const values = days.map(day => day[key]);
      const maximum = Math.max(1, ...values);
      const step = Math.max(1, Math.ceil(maximum / 3));
      const scale = showAxes ? step * 3 : maximum;
      const x = i => left + i * (right - left) / (days.length - 1);
      const y = value => bottom - value * (bottom - top) / scale;
      const path = 'M' + x(0) + ' ' + y(values[0]) + values.slice(1).map((value, i) => {
        const midpoint = (x(i) + x(i + 1)) / 2;
        return showAxes ? 'L' + x(i + 1) + ' ' + y(value)
          : 'C' + midpoint + ' ' + y(values[i]) + ' ' + midpoint + ' ' + y(value) + ' ' + x(i + 1) + ' ' + y(value);
      }).join('');
      const axes = showAxes ? [0, step, 2 * step, 3 * step].map(value =>
        '<path d="M' + left + ' ' + y(value) + 'H' + right + '" stroke="#4b4d65" stroke-dasharray="3 4"/><text x="0" y="' + (y(value) + 3) + '">' + value + '</text>'
      ).join('') + [0, Math.floor((days.length - 1) / 2), days.length - 1].map((i, index) =>
        '<text x="' + x(i) + '" y="' + (height - 5) + '" text-anchor="' + ['start', 'middle', 'end'][index] + '">' + escapeHtml(new Date(days[i].day + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })) + '</text>'
      ).join('') : '';
      const gradientId = id + '-gradient';
      const total = values.reduce((sum, value) => sum + value, 0);
      const empty = total === 0 ? '<text class="chart-empty" x="' + (left + right) / 2 + '" y="' + (top + bottom) / 2 + '" text-anchor="middle">' + (showAxes ? 'No new jobs in this period' : 'No events') + '</text>' : '';
      chart.innerHTML = '<svg class="trend-plot" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="' + label + '. Total: ' + total + '">' +
        '<defs><linearGradient id="' + gradientId + '" gradientUnits="userSpaceOnUse" x1="' + left + '" y1="0" x2="' + right + '" y2="0"><stop stop-color="' + color[0] + '"/><stop offset="1" stop-color="' + color[1] + '"/></linearGradient></defs>' + axes + empty +
        '<path d="' + path + '" fill="none" stroke="url(#' + gradientId + ')" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }

    function renderAnalyticsTrends() {
      if (!lastAnalyticsDays.length) return;
      renderTrend('analytics-created', lastAnalyticsDays, 'created', 'New jobs by day, UTC', ['#61c8df', '#8c6ae2'], true);
      renderTrend('analytics-delivered', lastAnalyticsDays, 'delivered', 'Delivered jobs by day', ['#6155a8', '#a887f0']);
      renderTrend('analytics-failed', lastAnalyticsDays, 'failed', 'Failed jobs by day', ['#fa6e8b', '#ffa087']);
    }

    window.addEventListener('resize', () => {
      if (!document.querySelector('[data-panel="overview"]').hidden) renderAnalyticsTrends();
    });

    async function loadAnalytics() {
      const request = ++analyticsRequest;
      try {
        const { days, statuses } = await api('/admin/api/analytics?days=' + analyticsDays.value);
        if (request !== analyticsRequest) return;
        document.getElementById('analytics-status').innerHTML = [
          ['pending', 'Pending', 'clock'], ['running', 'Running', 'activity'],
          ['delivered', 'Delivered', 'check'], ['failed', 'Failed', 'alert'],
        ].map(([key, label, icon]) => '<div><span class="analytics-status-icon">' + actionIcon(icon) + '</span><span>' + label + '</span><strong>' + (statuses[key] ?? 0) + '</strong></div>').join('');
        lastAnalyticsDays = days;
        renderAnalyticsTrends();
        for (const key of ['delivered', 'failed']) {
          document.getElementById('analytics-' + key + '-total').textContent = days.reduce((sum, day) => sum + day[key], 0);
        }
      } catch (err) {
        if (request !== analyticsRequest) return;
        showError(err);
      }
    }

    analyticsDays.addEventListener('change', loadAnalytics);

    function renderProjects(page = projectsPage) {
      const status = projectStatusFilter.value;
      const visibleProjects = projects.filter(p => status === 'all' || p.enabled === (status === 'active'));
      const limit = Number(projectsLimit.value);
      const lastPage = Math.max(1, Math.ceil(visibleProjects.length / limit));
      projectsPage = Math.min(page, lastPage);
      const offset = (projectsPage - 1) * limit;
      const tbody = document.getElementById('projects-body');
      tbody.innerHTML = visibleProjects.slice(offset, offset + limit).map(p => \`
        <tr>
          <td>
            <strong>\${escapeHtml(p.name)}</strong>
            <div class="mono muted">\${p.id.slice(0, 8)}…</div>
          </td>
          <td class="mono">\${escapeHtml(p.callback_url)}</td>
          <td>\${p.allowed_types.map(t => '<span class="tag">' + escapeHtml(t) + '</span>').join('')}</td>
          <td><span class="badge \${p.enabled ? 'ok' : 'off'}">\${p.enabled ? 'active' : 'disabled'}</span></td>
          <td class="mono">\${p.pending_jobs} / \${p.total_jobs}</td>
          <td>
            <div class="actions">
              <button class="icon-button secondary" title="\${p.enabled ? 'Disable' : 'Enable'}" aria-label="\${p.enabled ? 'Disable' : 'Enable'}" onclick="toggleProject('\${p.id}', this)">\${actionIcon(p.enabled ? 'pause' : 'play')}</button>
              <button class="icon-button secondary" title="Rotate API key" aria-label="Rotate API key" onclick="rotateKey('\${p.id}', this)">\${actionIcon('key')}</button>
              <button class="icon-button secondary" title="Edit" aria-label="Edit" onclick="editProject('\${p.id}')">\${actionIcon('edit')}</button>
              <button class="icon-button danger" title="Delete" aria-label="Delete" onclick="deleteProject('\${p.id}', this)">\${actionIcon('trash')}</button>
            </div>
          </td>
        </tr>
      \`).join('') || '<tr><td colspan="6" class="muted">' + (status === 'all' ? 'No projects yet' : 'No projects match this status') + '</td></tr>';
      renderPageButtons(projectsPageNumbers, projectsPrev, projectsNext, projectsPage, lastPage);
      document.getElementById('projects-page').textContent = pageRange(projectsPage, limit, visibleProjects.length, '0 projects');
      document.getElementById('projects-table-wrap').scrollTop = 0;
    }

    projectStatusFilter.addEventListener('change', () => renderProjects(1));
    projectsLimit.addEventListener('change', () => renderProjects(1));
    projectsPrev.addEventListener('click', () => renderProjects(projectsPage - 1));
    projectsNext.addEventListener('click', () => renderProjects(projectsPage + 1));
    projectsPageNumbers.addEventListener('click', event => {
      const button = event.target.closest('button[data-page]');
      if (button && Number(button.dataset.page) !== projectsPage) renderProjects(Number(button.dataset.page));
    });

    function pageRange(page, limit, total, emptyLabel) {
      return total ? ((page - 1) * limit + 1) + '–' + Math.min(page * limit, total) + ' of ' + total : emptyLabel;
    }

    function renderPageButtons(numbers, prev, next, page, lastPage) {
      const pages = lastPage <= 7
        ? Array.from({ length: lastPage }, (_, i) => i + 1)
        : [...new Set([1, ...Array.from({ length: 5 }, (_, i) => Math.min(Math.max(page - 2, 2), lastPage - 5) + i), lastPage])];
      const restoreFocus = numbers.contains(document.activeElement);
      numbers.innerHTML = pages.map((number, i) => {
        const gap = i > 0 && number - pages[i - 1] > 1 ? '<span class="pagination-gap" aria-hidden="true">…</span>' : '';
        return gap + '<button type="button" data-page="' + number + '" aria-label="Page ' + number + '"' +
          (number === page ? ' aria-current="page"' : '') + '>' + number + '</button>';
      }).join('');
      if (restoreFocus) numbers.querySelector('[aria-current]').focus();
      prev.disabled = page <= 1;
      next.disabled = page >= lastPage;
    }

    async function loadJobs(page = jobsPage) {
      const request = ++jobsRequest;
      const limit = Number(jobsLimit.value);
      jobsPrev.disabled = jobsNext.disabled = true;
      jobsPageNumbers.setAttribute('aria-busy', 'true');
      let data;
      try {
        data = fixtureJobs
          ? { jobs: fixtureJobs.slice((page - 1) * limit, page * limit), total: fixtureJobs.length }
          : await api('/admin/api/jobs?page=' + page + '&limit=' + limit);
        if (request !== jobsRequest) return;
        const lastPage = Math.max(1, Math.ceil(data.total / limit));
        if (page > lastPage) return loadJobs(lastPage);
        jobsPage = page;
        jobsLastPage = lastPage;
        renderPageButtons(jobsPageNumbers, jobsPrev, jobsNext, page, lastPage);
        document.getElementById('jobs-page').textContent = pageRange(page, limit, data.total, '0 jobs');
      } catch (err) {
        if (request === jobsRequest) {
          showError(err);
          renderPageButtons(jobsPageNumbers, jobsPrev, jobsNext, jobsPage, jobsLastPage);
        }
        return;
      } finally {
        if (request === jobsRequest) jobsPageNumbers.removeAttribute('aria-busy');
      }
      const tbody = document.getElementById('jobs-body');
      tbody.innerHTML = (data.jobs || []).map(j => {
        const cls = j.status === 'delivered' ? 'ok' : (j.status === 'failed' || j.status === 'cancelled' ? 'off' : 'warn');
        return \`
          <tr>
            <td class="mono muted">\${j.id.slice(0, 8)}…</td>
            <td>\${escapeHtml(j.project_name)}</td>
            <td><span class="tag">\${escapeHtml(j.type)}</span></td>
            <td><span class="badge \${cls}">\${j.status}</span></td>
            <td class="mono">\${j.attempt_count} / \${j.max_attempts}</td>
            <td class="mono muted">\${new Date(j.run_at).toISOString().replace('T', ' ').slice(0, 19)}</td>
          </tr>
        \`;
      }).join('') || '<tr><td colspan="6" class="muted">No jobs yet</td></tr>';
      document.getElementById('jobs-table-wrap').scrollTop = 0;
    }

    jobsLimit.addEventListener('change', () => loadJobs(1));
    jobsPrev.addEventListener('click', () => loadJobs(jobsPage - 1));
    jobsNext.addEventListener('click', () => loadJobs(jobsPage + 1));
    jobsPageNumbers.addEventListener('click', event => {
      const button = event.target.closest('button[data-page]');
      if (button && Number(button.dataset.page) !== jobsPage) void loadJobs(Number(button.dataset.page));
    });

    async function loadAll() {
      await Promise.all([loadProjects(), loadJobs()]);
    }

    async function toggleProject(id, button) {
      button.disabled = true;
      try {
        const project = await api('/admin/api/projects/' + id + '/toggle', { method: 'POST' });
        showToast(project.enabled ? 'Project enabled.' : 'Project disabled.');
        await loadProjects().catch(showError);
      } catch (err) {
        showError(err, 'Could not change the project status.');
      } finally {
        button.disabled = false;
      }
    }

    function editProject(id) {
      const project = projects.find(p => p.id === id);
      if (!project || projectSubmit.disabled) return;
      resetProjectForm();
      editingId = id;
      document.getElementById('project-form-title').textContent = 'Edit Project';
      projectForm.elements.namedItem('name').value = project.name;
      projectForm.elements.namedItem('callbackUrl').value = project.callback_url;
      projectForm.elements.namedItem('allowedTypes').value = project.allowed_types.join(', ');
      projectSubmit.textContent = 'Save changes';
      projectDialog.showModal();
    }

    async function deleteProject(id, button) {
      const project = projects.find(p => p.id === id);
      if (!project || !await confirmProjectAction({
        name: project.name, title: 'Delete project?', detail: 'All jobs and delivery history for this project will be permanently deleted.',
        label: 'Delete project', icon: 'trash', danger: true,
      })) return;
      button.disabled = true;
      try {
        await api('/admin/api/projects/' + id, { method: 'DELETE' });
        if (editingId === id) resetProjectForm();
        showToast('Project deleted.');
        await refreshDashboard();
      } catch (err) {
        showError(err, 'Could not delete the project.');
      } finally {
        button.disabled = false;
      }
    }

    async function rotateKey(id, button) {
      const name = projects.find(p => p.id === id)?.name;
      if (!name || !await confirmProjectAction({
        name, title: 'Rotate API key?', detail: 'The current key will stop working immediately.',
        label: 'Rotate key', icon: 'key',
      })) return;
      button.disabled = true;
      try {
        const data = await api('/admin/api/projects/' + id + '/rotate-key', { method: 'POST' });
        showSecret('New API key for ' + name, data.apiKey, null);
        showToast('API key rotated.');
      } catch (err) {
        showError(err, 'Could not rotate the API key.');
      } finally {
        button.disabled = false;
      }
    }

    document.getElementById('create-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const allowedTypes = String(fd.get('allowedTypes') || '')
        .split(',').map(s => s.trim()).filter(Boolean);
      const id = editingId;
      projectSubmit.disabled = cancelEdit.disabled = true;
      try {
        const data = await api('/admin/api/projects' + (id ? '/' + id : ''), {
          method: id ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: fd.get('name'),
            callbackUrl: fd.get('callbackUrl'),
            allowedTypes,
          }),
        });
        if (!id) showSecret('Project ' + data.project.name + ' created', data.apiKey, data.webhookSecret);
        projectDialog.close();
        resetProjectForm();
        showToast(id ? 'Project updated.' : 'Project created.');
        await refreshDashboard();
      } catch (err) {
        showError(err, id ? 'Could not update the project.' : 'Could not create the project.');
      } finally {
        projectSubmit.disabled = cancelEdit.disabled = false;
      }
    });

    async function refreshDashboard() {
      try {
        await Promise.all([loadAll(), refreshAnalyticsIfVisible()]);
      } catch (err) {
        showError(err);
      }
    }

    function refreshAnalyticsIfVisible() {
      if (!document.querySelector('[data-panel="overview"]').hidden) return loadAnalytics();
    }

    document.getElementById('refresh-data').addEventListener('click', refreshDashboard);
    window.addEventListener('hashchange', refreshAnalyticsIfVisible);
    refreshDashboard();
  </script>
</body>
</html>`;

const DOCS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>schedule-ms · API Docs</title>
  <style>
    ${GILROY_STYLES}
    :root {
      color-scheme: dark;
      --bg: #191a2b;
      --surface: #24263c;
      --border: #393b55;
      --text: #f4f2ff;
      --muted: #7e8da6;
      --cyan: #00f0ff;
      --pink: #ff2a85;
      --violet: #a855f7;
      --green: #00ff9d;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Gilroy, 'Segoe UI Variable', 'Segoe UI', sans-serif;
      background:
        radial-gradient(circle at 10% 0%, rgba(0, 240, 255, 0.12) 0%, transparent 38%),
        radial-gradient(circle at 90% 10%, rgba(255, 42, 133, 0.11) 0%, transparent 40%),
        var(--bg);
      color: var(--text);
      padding: 32px 24px;
      line-height: 1.6;
      min-height: 100vh;
    }
    .container { max-width: 960px; margin: 0 auto; }
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      margin-bottom: 26px;
      flex-wrap: wrap;
    }
    h1 {
      margin: 0;
      font-size: 24px;
      font-weight: 800;
      text-shadow: 0 0 18px rgba(0, 240, 255, 0.45);
    }
    .subtitle { color: var(--muted); margin: 4px 0 0; font-size: 13px; }
    .btn {
      height: 38px;
      padding: 0 16px;
      border-radius: 8px;
      border: 1px solid rgba(0, 240, 255, 0.25);
      background: rgba(22, 29, 49, 0.9);
      color: var(--text);
      font-weight: 600;
      font-size: 13px;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
    }
    .btn:hover { border-color: var(--cyan); box-shadow: 0 0 12px rgba(0, 240, 255, 0.2); }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 22px;
      margin-bottom: 20px;
      backdrop-filter: blur(12px);
    }
    h2 { margin: 0 0 12px; font-size: 17px; color: var(--cyan); }
    h3 { margin: 16px 0 8px; font-size: 14px; color: #d8b4fe; }
    pre {
      background: rgba(5, 8, 16, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
      padding: 12px 14px;
      overflow-x: auto;
      font-family: ui-monospace, monospace;
      font-size: 12px;
      color: #cbd5e1;
    }
    code { font-family: ui-monospace, monospace; font-size: 12px; color: var(--green); }
    ul { margin: 8px 0; padding-left: 20px; color: #cbd5e1; font-size: 14px; }
    li { margin-bottom: 4px; }
    .method {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 5px;
      font-family: ui-monospace, monospace;
      font-size: 12px;
      font-weight: 700;
      margin-right: 6px;
      background: rgba(0, 240, 255, 0.14);
      color: var(--cyan);
      border: 1px solid rgba(0, 240, 255, 0.35);
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="topbar">
      <div>
        <h1>schedule-ms · API Docs</h1>
        <p class="subtitle">Integration guide, API endpoints, and webhook signature verification</p>
      </div>
      <div style="display:flex; gap:10px; flex-wrap:wrap;">
        <button type="button" class="btn" id="copy-doc-btn" style="cursor:pointer; border-color:rgba(0,255,157,0.45); color:#00ff9d;">Copy as Markdown</button>
        <a href="/admin" class="btn">← Back to admin</a>
      </div>
    </div>

    <div class="card">
      <h2>1. Authentication</h2>
      <p>Send the project API key in the header of every <code>/jobs</code> request.</p>
      <pre>Authorization: Bearer &lt;api_key&gt;</pre>
      <ul>
        <li>Missing, invalid, or disabled key → <code>401 Unauthorized</code></li>
        <li>Request for a job belonging to another project → <code>404 Not Found</code></li>
      </ul>
    </div>

    <div class="card">
      <h2>2. API Endpoints</h2>

      <h3><span class="method">POST</span> /jobs — Schedule a job</h3>
      <pre>{
  "type": "steply.timer",
  "run_at": "2026-12-01T10:00:00Z",
  "payload": { "timer_id": "t_123" },
  "idempotency_key": "steply.timer:t_123"
}</pre>
      <ul>
        <li><code>type</code> — must be listed in the project’s <code>allowed_types</code>.</li>
        <li><code>run_at</code> — RFC 3339 with a time zone offset (<code>Z</code> or <code>±HH:MM</code>).</li>
        <li><code>payload</code> — JSON object up to 16 KiB.</li>
        <li><code>201</code> — created, <code>200</code> for a repeat with the same data, <code>409</code> for conflicting data, and <code>429</code> when rate limited.</li>
      </ul>

      <h3><span class="method">GET</span> /jobs/:id — Get job status</h3>
      <p>Returns the status (<code>pending</code>, <code>running</code>, <code>delivered</code>, <code>failed</code>, <code>cancelled</code>), timestamps, and attempt count.</p>

      <h3><span class="method">DELETE</span> /jobs/:id — Cancel a job</h3>
      <ul>
        <li><code>pending</code> or already <code>cancelled</code> → <code>204 No Content</code></li>
        <li><code>running</code>, <code>delivered</code> or <code>failed</code> → <code>409 Conflict</code></li>
      </ul>

      <h3>Service Endpoints</h3>
      <ul>
        <li><code>GET /health</code> → <code>200 {"status":"ok"}</code></li>
        <li><code>GET /uptime</code> → <code>200 {"startedAt":"...","uptimeSeconds":123}</code></li>
        <li><code>POST /internal/wake</code> (<code>Authorization: Bearer &lt;INTERNAL_WAKE_KEY&gt;</code> header) → wakes the worker.</li>
      </ul>
    </div>

    <div class="card">
      <h2>3. Receiving and Verifying Webhooks</h2>
      <p>The service sends a <code>POST</code> to the project’s <code>callback_url</code> with the <code>X-Webhook-Timestamp</code> and <code>X-Webhook-Signature: v1=&lt;hex&gt;</code> headers.</p>
      <pre>{
  "job_id": "550e8400-e29b-41d4-a716-446655440000",
  "type": "steply.timer",
  "run_at": "2026-12-01T10:00:00.000Z",
  "payload": { "timer_id": "t_123" }
}</pre>
      <ul>
        <li>Check that <code>|now - X-Webhook-Timestamp| &lt;= 300</code> seconds.</li>
        <li>Compute <code>HMAC-SHA256(webhook_secret, "&lt;timestamp&gt;.&lt;raw_body&gt;")</code> and compare it with <code>v1=&lt;hex&gt;</code> using <code>crypto.timingSafeEqual</code>.</li>
        <li>Deduplicate by <code>job_id</code> because delivery is <em>at least once</em>.</li>
      </ul>
    </div>

    <div class="card">
      <h2>4. Retry Policy</h2>
      <ul>
        <li>Up to five attempts, with a 10-second request timeout and redirects disabled.</li>
        <li><code>2xx</code> → <code>delivered</code>.</li>
        <li>Network errors, timeouts, <code>408</code>, <code>429</code>, and <code>5xx</code> trigger retries after <strong>5s → 30s → 2m → 10m</strong>, then the job is marked <code>failed</code>.</li>
        <li>Other HTTP codes, including <code>400</code>, <code>401</code>, <code>403</code>, <code>404</code>, and <code>3xx</code>, mark the job <code>failed</code> immediately.</li>
      </ul>
    </div>
  </div>
  <script>
    const DOC_MD = \`# schedule-ms API Guide

## Auth
Header: Authorization: Bearer <api_key>
- Missing/invalid/disabled key -> 401
- Foreign job ID -> 404

## Endpoints

### POST /jobs
Body:
{
  "type": "steply.timer",
  "run_at": "2026-12-01T10:00:00Z",
  "payload": { "timer_id": "t_123" },
  "idempotency_key": "steply.timer:t_123"
}
- type: must be in project allowed_types
- run_at: RFC 3339 with timezone (Z or +-HH:MM)
- payload: JSON object up to 16 KiB
- 201 created, 200 idempotent replay, 409 conflict, 429 rate/pending limit

### GET /jobs/:id
Returns job status (pending, running, delivered, failed, cancelled), timestamps, attempt_count.

### DELETE /jobs/:id
- pending or cancelled -> 204
- running, delivered, failed -> 409

### Service
- GET /health -> 200 {"status":"ok"}
- GET /uptime -> 200 {"startedAt":"...","uptimeSeconds":123}
- POST /internal/wake (Authorization: Bearer <INTERNAL_WAKE_KEY>)

## Webhook Delivery & Verification
POST to project callback_url
Headers:
- X-Webhook-Timestamp: <unix_seconds>
- X-Webhook-Signature: v1=<hex>
Body:
{
  "job_id": "<uuid>",
  "type": "steply.timer",
  "run_at": "2026-12-01T10:00:00.000Z",
  "payload": { ... }
}
Verify:
1. |now - X-Webhook-Timestamp| <= 300s
2. HMAC-SHA256(webhook_secret, "<timestamp>.<raw_body>") == v1=<hex> (timingSafeEqual)
3. Deduplicate by job_id (at-least-once delivery)

## Retries
5 attempts max, 10s timeout, no redirects.
2xx -> delivered.
Network/timeout/408/429/5xx -> retry after 5s, 30s, 2m, 10m -> failed.
Other HTTP codes -> failed.\`;

    document.getElementById('copy-doc-btn').addEventListener('click', (e) => {
      const btn = e.currentTarget;
      navigator.clipboard.writeText(DOC_MD).then(() => {
        const prev = btn.textContent;
        btn.textContent = 'Copied ✓';
        setTimeout(() => { btn.textContent = prev; }, 1500);
      });
    });
  </script>
</body>
</html>`;

export function registerAdminRoutes(
  app: FastifyInstance,
  pool: Pool,
  config: AppConfig,
  worker: Pick<DeliveryWorker, 'notifyNewJob'>
): void {
  async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!config.adminPassword) {
      await reply.code(503).send({ error: 'Admin panel is disabled (ADMIN_PASSWORD not set)' });
      return;
    }

    const auth = request.headers.authorization;
    if (!auth || !auth.startsWith('Basic ')) {
      await reply
        .code(401)
        .header('WWW-Authenticate', 'Basic realm="schedule-ms Admin"')
        .send({ error: 'Unauthorized' });
      return;
    }

    const decoded = Buffer.from(auth.slice('Basic '.length).trim(), 'base64').toString('utf8');
    const sepIdx = decoded.indexOf(':');
    if (sepIdx === -1) {
      await reply
        .code(401)
        .header('WWW-Authenticate', 'Basic realm="schedule-ms Admin"')
        .send({ error: 'Unauthorized' });
      return;
    }

    const user = decoded.slice(0, sepIdx);
    const pass = decoded.slice(sepIdx + 1);
    if (!timingSafeEqualStr(user, config.adminUser) || !timingSafeEqualStr(pass, config.adminPassword)) {
      await reply
        .code(401)
        .header('WWW-Authenticate', 'Basic realm="schedule-ms Admin"')
        .send({ error: 'Unauthorized' });
      return;
    }
  }

  app.get('/admin', { preHandler: requireAdmin }, async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(ADMIN_HTML);
  });

  app.get('/admin/docs', { preHandler: requireAdmin }, async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(DOCS_HTML);
  });

  app.get('/admin/avatar', { preHandler: requireAdmin }, async (_req, reply) => {
    const avatar = await readFile(new URL('../../src/api/assets/admin-avatar.jpg', import.meta.url));
    return reply.type('image/jpeg').header('Cache-Control', 'private, max-age=86400').send(avatar);
  });

  app.get<{ Params: { weight: string } }>('/admin/fonts/:weight', { preHandler: requireAdmin }, async (request, reply) => {
    const filenames = { light: 'Gilroy-Light.otf', 'extra-bold': 'Gilroy-ExtraBold.otf' } as const;
    const weight = request.params.weight;
    if (weight !== 'light' && weight !== 'extra-bold') return reply.code(404).send();
    try {
      const font = await readFile(new URL('../../src/api/assets/' + filenames[weight], import.meta.url));
      return reply.type('font/otf').header('Cache-Control', 'private, max-age=86400').send(font);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return reply.code(404).send();
      throw error;
    }
  });

  app.get('/admin/api/projects', { preHandler: requireAdmin }, async () => {
    const res = await pool.query(
      `SELECT p.id, p.name, p.callback_url, p.allowed_types, p.enabled, p.created_at,
              COUNT(j.id) FILTER (WHERE j.status = 'pending')::int AS pending_jobs,
              COUNT(j.id)::int AS total_jobs
       FROM projects p
       LEFT JOIN jobs j ON j.project_id = p.id
       GROUP BY p.id
       ORDER BY p.created_at DESC`
    );
    return { projects: res.rows };
  });

  app.get<{ Querystring: { days?: string } }>('/admin/api/analytics', { preHandler: requireAdmin }, async (request, reply) => {
    const days = Number(request.query.days ?? 14);
    if (![7, 14, 30].includes(days)) {
      return reply.code(400).send({ error: 'Choose a period of 7, 14, or 30 days' });
    }

    const [timeline, totals] = await Promise.all([
      pool.query(
        `WITH calendar AS (
           SELECT (NOW() AT TIME ZONE 'UTC')::date - n AS day
           FROM generate_series(0, $1::int - 1) AS n
         ), bounds AS (
           SELECT MIN(day)::timestamp AT TIME ZONE 'UTC' AS period_start,
                  (MAX(day) + 1)::timestamp AT TIME ZONE 'UTC' AS period_end
           FROM calendar
         ), created AS (
           SELECT (created_at AT TIME ZONE 'UTC')::date AS day, COUNT(*)::int AS count
           FROM jobs, bounds
           WHERE created_at >= period_start AND created_at < period_end
           GROUP BY 1
         ), completed AS (
           SELECT (finished_at AT TIME ZONE 'UTC')::date AS day,
                  COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered,
                  COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
           FROM jobs, bounds
           WHERE status IN ('delivered', 'failed') AND finished_at >= period_start AND finished_at < period_end
           GROUP BY 1
         )
         SELECT to_char(calendar.day, 'YYYY-MM-DD') AS day, COALESCE(created.count, 0) AS created,
                COALESCE(completed.delivered, 0) AS delivered, COALESCE(completed.failed, 0) AS failed
         FROM calendar
         LEFT JOIN created USING (day)
         LEFT JOIN completed USING (day)
         ORDER BY calendar.day`,
        [days]
      ),
      pool.query<{ status: string; count: number }>('SELECT status, COUNT(*)::int AS count FROM jobs GROUP BY status'),
    ]);

    return {
      days: timeline.rows,
      statuses: Object.fromEntries(totals.rows.map(({ status, count }) => [status, count])),
    };
  });

  app.post('/admin/api/projects', { preHandler: requireAdmin }, async (request, reply) => {
    const body = request.body as {
      name?: string;
      callbackUrl?: string;
      allowedTypes?: string[];
    };
    if (!body?.name || !body?.callbackUrl || !Array.isArray(body.allowedTypes)) {
      return reply.code(400).send({ error: 'name, callbackUrl, and allowedTypes are required' });
    }
    try {
      const result = await createProject(pool, {
        name: body.name,
        callbackUrl: body.callbackUrl,
        allowedTypes: body.allowedTypes,
        encryptionKey: config.encryptionKey,
        allowPrivateCallbacks: config.allowPrivateCallbacks,
      });
      return reply.code(201).send({
        project: {
          id: result.project.id,
          name: result.project.name,
          callback_url: result.project.callback_url,
          allowed_types: result.project.allowed_types,
          enabled: result.project.enabled,
        },
        apiKey: result.apiKey,
        webhookSecret: result.webhookSecret,
      });
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : 'Failed to create project',
      });
    }
  });

  const projectMutation = {
    preHandler: requireAdmin,
    schema: {
      params: {
        type: 'object', required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
    },
  };

  app.patch<{ Params: { id: string } }>('/admin/api/projects/:id', projectMutation, async (request, reply) => {
    const body = request.body as { name?: unknown; callbackUrl?: unknown; allowedTypes?: unknown } | null;
    if (typeof body?.name !== 'string' || !body.name.trim() ||
        typeof body.callbackUrl !== 'string' || !Array.isArray(body.allowedTypes) ||
        !body.allowedTypes.length || body.allowedTypes.some(type => typeof type !== 'string' || !type.trim())) {
      return reply.code(400).send({ error: 'Enter a name, callback URL, and at least one job type' });
    }
    const callbackUrl = body.callbackUrl.trim();
    try {
      validateCallbackUrl(callbackUrl, config.allowPrivateCallbacks);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : 'Invalid callback URL' });
    }
    try {
      const result = await pool.query(
        `UPDATE projects SET name = $1, callback_url = $2, allowed_types = $3 WHERE id = $4
         RETURNING id, name, callback_url, allowed_types, enabled`,
        [body.name.trim(), callbackUrl, body.allowedTypes.map(type => type.trim()), request.params.id]
      );
      if (!result.rowCount) return reply.code(404).send({ error: 'Project not found' });
      return { project: result.rows[0] };
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === '23505') {
        return reply.code(409).send({ error: 'A project with that name already exists' });
      }
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>('/admin/api/projects/:id', projectMutation, async (request, reply) => {
    const result = await pool.query('DELETE FROM projects WHERE id = $1', [request.params.id]);
    if (!result.rowCount) return reply.code(404).send({ error: 'Project not found' });
    return reply.code(204).send();
  });

  app.post('/admin/api/projects/:id/toggle', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await pool.query<{ id: string; enabled: boolean }>(
      'UPDATE projects SET enabled = NOT enabled WHERE id = $1 RETURNING id, enabled',
      [id]
    );
    const project = res.rows[0];
    if (!project) {
      return reply.code(404).send({ error: 'Project not found' });
    }
    if (project.enabled) await worker.notifyNewJob(new Date());
    return project;
  });

  app.post('/admin/api/projects/:id/rotate-key', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const { apiKey } = await rotateProjectApiKey(pool, { id });
      return { apiKey };
    } catch {
      return reply.code(404).send({ error: 'Project not found' });
    }
  });

  app.get<{ Querystring: { page?: string; limit?: string } }>('/admin/api/jobs', { preHandler: requireAdmin }, async (request, reply) => {
    const page = Number(request.query.page ?? 1);
    const limit = Number(request.query.limit ?? 50);
    const offset = (page - 1) * limit;
    if (!Number.isSafeInteger(page) || page < 1 || ![10, 25, 50, 100].includes(limit) || !Number.isSafeInteger(offset)) {
      return reply.code(400).send({ error: 'Invalid page number or page size' });
    }
    const [res, count] = await Promise.all([pool.query(
      `SELECT j.id, p.name AS project_name, j.type, j.status,
              j.attempt_count, j.max_attempts, j.run_at
       FROM jobs j
       JOIN projects p ON p.id = j.project_id
       ORDER BY j.created_at DESC, j.id DESC
       LIMIT $1 OFFSET $2`, [limit, offset]
    ), pool.query<{ total: string }>('SELECT COUNT(*) AS total FROM jobs')]);
    return { jobs: res.rows, total: Number(count.rows[0]?.total ?? 0) };
  });
}
