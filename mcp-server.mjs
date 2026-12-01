import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { chromium } from 'playwright';
import { z } from 'zod';

const template = new URL('./curve-calculator.html', import.meta.url);
const plotMarker = '<!-- MCP_PLOT_DATA -->';
const range = z.tuple([z.number(), z.number()]).refine(
  ([min, max]) => min < max && Number.isFinite(max - min),
  '区间下限必须小于上限，且跨度必须为有限数。',
);
const variable = z.string().max(64).regex(/^[\p{L}_][\p{L}\p{N}_]*$/u);

const server = new McpServer({ name: 'mathcurve', version: '1.0.0' });

async function launchBrowser() {
  // Playwright Chromium is preferred. Use a locally installed browser if needed.
  for (const channel of [undefined, 'chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, timeout: 5_000 });
    } catch (error) {
      if (!error.message.includes("Executable doesn't exist") &&
          !error.message.includes('distribution') && !error.message.includes('is not found')) {
        throw error;
      }
    }
  }
  throw new Error('找不到可用的浏览器。请运行 npx playwright install chromium。');
}

async function renderPlot(htmlPath, pngPath) {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.setDefaultTimeout(10_000);
    let pageError;
    page.on('pageerror', error => { pageError = error; });
    await page.goto(pathToFileURL(htmlPath).href);
    if (pageError) throw pageError;

    const plot = await page.evaluate(() => window.mathCurvePlotResult);
    if (!plot) throw new Error('画板没有返回绘图结果。');
    if (plot.errors.length) throw new Error(plot.errors.join('\n'));

    await page.addStyleTag({ content: `
      main { height: calc(100vh - 66px); min-height: 0; }
      aside { min-height: 0; }
      .plot-picker { display: none; }
    ` });
    await page.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    const png = await page.locator('#plot-area').screenshot({ path: pngPath });
    return { plot, png };
  } finally {
    await browser.close();
  }
}

server.registerTool('plot_curve', {
  title: '绘制函数曲线',
  description: '使用 mathCurve HTML 画板绘制一个或多个数学函数。返回 PNG 预览及可离线编辑的 HTML。支持 y=sin(x)、x²、f(t)=√(t) 和 x < 0 ? -x : x 等语法。',
  inputSchema: {
    expressions: z.union([z.string().min(1).max(8192), z.array(z.string().max(512)).min(1).max(16)])
      .describe('一个公式、多行公式字符串或公式数组。可用 f(x)=... 命名函数，并在其他公式中调用。'),
    axis: variable.optional().describe('横轴变量。优先选 x，否则选第一个函数参数。'),
    xRange: range.optional().describe('横轴范围 [下限, 上限]，默认为 [-10, 10]。'),
    yRange: range.optional().describe('纵轴范围 [下限, 上限]，省略时根据曲线自动调整。'),
    variables: z.record(variable, z.number()).optional().describe('变量初值，例如 {"a": 2}。'),
  },
}, async ({ expressions, axis, xRange = [-10, 10], yRange, variables }) => {
  let outputDir;
  try {
    const formulas = (Array.isArray(expressions) ? expressions : expressions.split(/\r\n?|\n/))
      .map(expression => expression.trim()).filter(Boolean);
    if (!formulas.length || formulas.length > 16 || formulas.some(formula => formula.length > 512)) {
      throw new Error('请输入 1 到 16 条公式，每条最多 512 个字符。');
    }
    const html = await readFile(template, 'utf8');
    if (!html.includes(plotMarker)) throw new Error('画板模板缺少 MCP 数据占位符。');
    // Escape '<' so expressions are JSON data even when they contain HTML syntax.
    const data = JSON.stringify({ expressions: formulas, axis, xRange, yRange, variables })
      .replaceAll('<', '\\u003c');
    const payload = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<script id="mcp-plot-data" type="application/json">${data}</script>`;

    outputDir = await mkdtemp(join(tmpdir(), 'mathcurve-'));
    const htmlPath = join(outputDir, 'curve-calculator.html');
    const pngPath = join(outputDir, 'curve.png');
    await writeFile(htmlPath, html.replace(plotMarker, () => payload), 'utf8');
    const { plot, png } = await renderPlot(htmlPath, pngPath);
    return {
      content: [
        { type: 'text', text: `横轴 ${plot.axis}，绘制 ${plot.curveCount} 条曲线。\n交互 HTML ${htmlPath}\nPNG 预览 ${pngPath}` },
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
      ],
      structuredContent: { axis: plot.axis, bounds: plot.bounds, curveCount: plot.curveCount, htmlPath, pngPath },
    };
  } catch (error) {
    if (outputDir) await rm(outputDir, { recursive: true, force: true }).catch(cleanupError => {
      console.error(cleanupError);
    });
    return { isError: true, content: [{ type: 'text', text: `绘图失败。${error.message}` }] };
  }
});

await server.connect(new StdioServerTransport());
