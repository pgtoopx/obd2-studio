/**
 * OBD2 Studio — Responsive Canvas Charts
 */

const chartRedrawMap = new WeakMap();
const chartCanvasSet = new Set();
let chartResizeObserver = null;

function registerChartCanvas(canvas, redrawFn) {
  if (!canvas || typeof redrawFn !== "function") return;
  chartRedrawMap.set(canvas, redrawFn);
  chartCanvasSet.add(canvas);
  if (typeof ResizeObserver !== "undefined") {
    if (!chartResizeObserver) {
      chartResizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const fn = chartRedrawMap.get(entry.target);
          if (typeof fn === "function") fn();
        }
      });
    }
    chartResizeObserver.observe(canvas);
  }
}

window.addEventListener("resize", () => {
  chartCanvasSet.forEach((canvas) => {
    if (!document.body.contains(canvas)) {
      chartCanvasSet.delete(canvas);
      return;
    }
    const fn = chartRedrawMap.get(canvas);
    if (typeof fn === "function") fn();
  });
});

function drawMultiSeriesChart(canvas, historyTelemetry, seriesList) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  const allVals = [];
  seriesList.forEach((s) => {
    (historyTelemetry[s.id] || []).forEach((pt) => {
      if (typeof pt.v === "number") allVals.push(pt.v);
    });
  });

  const isLightTheme = document.documentElement.classList.contains("theme-light");
  const gridColor = isLightTheme ? "#cbd5e1" : "#1e293b";
  const labelColor = isLightTheme ? "#475569" : "#94a3b8";

  if (allVals.length < 2) {
    ctx.fillStyle = labelColor;
    ctx.font = "12px monospace";
    ctx.textAlign = "center";
    ctx.fillText("Esperando muestras en vivo...", w / 2, h / 2);
    return;
  }

  let minV = Math.min(...allVals);
  let maxV = Math.max(...allVals);
  if (maxV - minV < 5) {
    minV -= 5;
    maxV += 5;
  } else {
    const pad = (maxV - minV) * 0.12;
    minV -= pad;
    maxV += pad;
  }

  const padL = 36;
  const padR = 10;
  const padT = 10;
  const padB = 18;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.fillStyle = labelColor;
  ctx.font = "10px monospace";
  ctx.textAlign = "right";
  for (let i = 0; i <= 3; i++) {
    const y = padT + (plotH * i) / 3;
    const lbl = (maxV - ((maxV - minV) * i) / 3).toFixed(0);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillText(lbl, padL - 5, y + 3);
  }

  seriesList.forEach((s) => {
    const arr = historyTelemetry[s.id] || [];
    if (arr.length < 2) return;
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    arr.forEach((pt, i) => {
      const x = padL + (i / (arr.length - 1)) * plotW;
      const y = padT + plotH - ((pt.v - minV) / (maxV - minV)) * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  });
}

function drawThermalChart() {
  const canvas = document.getElementById("thermalChart");
  if (!canvas) return;
  drawMultiSeriesChart(canvas, activeTransport?.history || {}, [
    { id: "0105", color: "#38bdf8" },
    { id: "016B", color: "#fbbf24" },
    { id: "015C", color: "#34d399" },
  ]);
}

function redrawActiveRecordingChart() {
  const panel = document.getElementById("recordingViewerPanel");
  const canvas = document.getElementById("rvChart");
  if (!panel || panel.classList.contains("hidden") || !canvas || !viewedRecording) return;
  const rows = viewedRecording.rows || [];
  const recHist = {
    "0105": rows.map((r) => ({ t: "", v: r["0105"] })).filter((p) => typeof p.v === "number"),
    "010B": rows.map((r) => ({ t: "", v: r["010B"] })).filter((p) => typeof p.v === "number"),
    "010C_scaled": rows.map((r) => ({ t: "", v: typeof r["010C"] === "number" ? Math.round(r["010C"] / 20) : null })).filter((p) => typeof p.v === "number"),
  };
  drawMultiSeriesChart(canvas, recHist, [
    { id: "0105", color: "#38bdf8" },
    { id: "010B", color: "#c084fc" },
    { id: "010C_scaled", color: "#34d399" },
  ]);
}
