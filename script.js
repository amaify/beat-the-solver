// Beat the Solver: schedule a factory batch across one day of power prices.
//
// The day is split into 15-minute "slots". The batch runs as one-hour "blocks",
// and each block is stored as the slot it starts in.

// ---------------------------------------------------------------------------
// Game rules
// ---------------------------------------------------------------------------

const SLOTS_PER_HOUR = 4;
const SLOTS_PER_DAY = 24 * SLOTS_PER_HOUR;
const HOURS_PER_SLOT = 1 / SLOTS_PER_HOUR;
const SLOTS_PER_BLOCK = SLOTS_PER_HOUR; // a block is one hour
const LAST_BLOCK_START = SLOTS_PER_DAY - SLOTS_PER_BLOCK;
const BLOCKS_PER_DAY = 6;
const BATCH_POWER_MW = 2;
const PEAK_FEE_PER_MW = 250;

// Loads and costs are floats: values closer than this count as equal.
const FLOAT_TOLERANCE = 1e-9;

// ---------------------------------------------------------------------------
// Chart layout (SVG units)
// ---------------------------------------------------------------------------

const DEFAULT_CHART_WIDTH = 800;
const NARROW_CHART_WIDTH = 500;
const CHART_HEIGHT = 330;
const CHART_LEFT = 34;
const CHART_RIGHT_PADDING = 4;
const AXIS_LABEL_GAP = 5;

const PLOT_TOP = 18;
const PLOT_HEIGHT = 287;
const PRICE_TITLE_Y = 10;
const PRICE_PANEL_HEIGHT = 102;
const LOAD_TITLE_Y = 150;
const LOAD_PANEL_BOTTOM = 268;
const LOAD_PANEL_HEIGHT = 108;

const PLAYER_TRACK_Y = 278;
const SOLVER_TRACK_Y = 294;
const TRACK_HEIGHT = 11;
const TRACK_LABEL_BASELINE = 9; // below the top of its track
const TIME_LABELS_Y = 322;

const PLAYBACK_STEP_MS = 75;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const getElement = (id) => document.getElementById(id);
const chart = getElement("chart");

let dayNumber = 1;
let today = null; // the day being played: see generateDay
let playerBlocks = [];
let isSolverShown = false;

let chartWidth = DEFAULT_CHART_WIDTH;
let isChartFocused = false;
let keyboardCursorSlot = 8 * SLOTS_PER_HOUR; // 08:00
let playbackSlot = -1; // -1 means nothing is playing
let playbackTimer = null;
let audioContext = null;

// ---------------------------------------------------------------------------
// Generating a day
// ---------------------------------------------------------------------------

// Seeded random numbers (mulberry32), so a day number always gives the same day.
function createRandom(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// A smooth hill centred on `centerHour`, between 0 and 1.
function bellCurve(hour, centerHour, width) {
  return Math.exp(-((hour - centerHour) ** 2) / (2 * width * width));
}

// Returns the day's data:
//   prices          €/MWh for each slot
//   siteLoad        MW the site uses in each slot, without the batch
//   sitePeak        highest value in siteLoad
//   solverSchedule  the cheapest schedule, from findCheapestSchedule
function generateDay(number) {
  const random = createRandom(number * 9973);
  const randomBetween = (min, range) => min + random() * range;

  // The order of these calls matters: changing it changes every day.
  const morningPriceRise = randomBetween(40, 50);
  const solarPriceDip = randomBetween(20, 90);
  const eveningPriceRise = randomBetween(60, 70);
  const nightPrice = randomBetween(60, 30);
  const shiftStartHour = randomBetween(6, 4);
  const shiftEndHour = randomBetween(14, 5);
  const shiftLoad = randomBetween(2, 1.5);
  const windPriceDip = random() * 85;
  const windHour = randomBetween(1, 4);
  const spikeLoad = randomBetween(1.5, 1.5);
  const spikeHour = randomBetween(7, 11);

  const prices = [];
  const siteLoad = [];
  let hourlyLoadNoise = 0;

  for (let slot = 0; slot < SLOTS_PER_DAY; slot++) {
    const hour = slot / SLOTS_PER_HOUR;

    const price =
      nightPrice +
      morningPriceRise * bellCurve(hour, 8, 1.6) -
      solarPriceDip * bellCurve(hour, 13, 2.4) -
      windPriceDip * bellCurve(hour, windHour, 1.8) +
      eveningPriceRise * bellCurve(hour, 19, 1.8) +
      (random() - 0.5) * 18;
    prices.push(Math.max(-10, Math.round(price)));

    if (slot % SLOTS_PER_HOUR === 0) hourlyLoadNoise = (random() - 0.5) * 0.8;

    // Close to 1 during the work shift and close to 0 outside it.
    const shiftActivity =
      1 /
      (1 + Math.exp(-(hour - shiftStartHour) * 2.5)) /
      (1 + Math.exp((hour - shiftEndHour) * 1.8));
    const load =
      3 +
      shiftLoad * shiftActivity +
      spikeLoad * bellCurve(hour, spikeHour, 0.6) +
      hourlyLoadNoise;
    siteLoad.push(Math.round(load * 10) / 10);
  }

  const day = { prices, siteLoad, sitePeak: Math.max(...siteLoad) };
  day.solverSchedule = findCheapestSchedule(day);
  return day;
}

// ---------------------------------------------------------------------------
// Blocks and costs
// ---------------------------------------------------------------------------

function isSlotInBlock(slot, blockStart) {
  return slot >= blockStart && slot < blockStart + SLOTS_PER_BLOCK;
}

function isSlotScheduled(slot, blocks) {
  return blocks.some((blockStart) => isSlotInBlock(slot, blockStart));
}

function doBlocksOverlap(startA, startB) {
  return startA < startB + SLOTS_PER_BLOCK && startB < startA + SLOTS_PER_BLOCK;
}

function getBlockEnergyCost(day, blockStart) {
  let cost = 0;
  for (let slot = blockStart; slot < blockStart + SLOTS_PER_BLOCK; slot++) {
    cost += day.prices[slot] * BATCH_POWER_MW * HOURS_PER_SLOT;
  }
  return cost;
}

// The site's highest load while the block runs, batch included.
function getBlockPeakLoad(day, blockStart) {
  const blockLoad = day.siteLoad.slice(blockStart, blockStart + SLOTS_PER_BLOCK);
  return Math.max(...blockLoad) + BATCH_POWER_MW;
}

function getScheduleCost(day, blocks) {
  let energyCost = 0;
  let peakLoad = day.sitePeak;

  for (const blockStart of blocks) {
    energyCost += getBlockEnergyCost(day, blockStart);
    peakLoad = Math.max(peakLoad, getBlockPeakLoad(day, blockStart));
  }

  const peakCost = (peakLoad - day.sitePeak) * PEAK_FEE_PER_MW;
  return { energyCost, peakCost, totalCost: energyCost + peakCost };
}

// ---------------------------------------------------------------------------
// Solver
// ---------------------------------------------------------------------------

// Tries every peak the batch could cause. For each one it finds the cheapest
// blocks that stay under it, then keeps the cheapest result overall.
function findCheapestSchedule(day) {
  const peakLimits = new Set([day.sitePeak]);
  for (const load of day.siteLoad) {
    if (load + BATCH_POWER_MW > day.sitePeak) peakLimits.add(load + BATCH_POWER_MW);
  }

  let cheapest = null;
  for (const peakLimit of peakLimits) {
    const blocks = findCheapestBlocksUnder(day, peakLimit);
    if (!blocks) continue;

    const cost = getScheduleCost(day, blocks);
    if (!cheapest || cost.totalCost < cheapest.totalCost - FLOAT_TOLERANCE) {
      cheapest = { ...cost, blocks };
    }
  }
  return cheapest;
}

// Dynamic programming. bestCost[s][n] is the lowest energy cost of placing
// n blocks inside the first s slots. Returns null if the blocks do not fit.
function findCheapestBlocksUnder(day, peakLimit) {
  const bestCost = Array.from({ length: SLOTS_PER_DAY + 1 }, () =>
    Array(BLOCKS_PER_DAY + 1).fill(Infinity),
  );
  const blockEndsHere = bestCost.map((row) => row.map(() => false));
  bestCost[0][0] = 0;

  for (let slotCount = 1; slotCount <= SLOTS_PER_DAY; slotCount++) {
    // The block that would finish on the latest slot.
    const blockStart = slotCount - SLOTS_PER_BLOCK;
    const blockFits =
      blockStart >= 0 && getBlockPeakLoad(day, blockStart) <= peakLimit + FLOAT_TOLERANCE;

    for (let blockCount = 0; blockCount <= BLOCKS_PER_DAY; blockCount++) {
      // Option 1: leave the latest slot empty.
      bestCost[slotCount][blockCount] = bestCost[slotCount - 1][blockCount];

      // Option 2: finish a block on the latest slot.
      if (blockCount === 0 || !blockFits) continue;
      const cost = bestCost[blockStart][blockCount - 1] + getBlockEnergyCost(day, blockStart);
      if (cost < bestCost[slotCount][blockCount]) {
        bestCost[slotCount][blockCount] = cost;
        blockEndsHere[slotCount][blockCount] = true;
      }
    }
  }

  if (!isFinite(bestCost[SLOTS_PER_DAY][BLOCKS_PER_DAY])) return null;

  // Walk backwards to recover which blocks were chosen.
  const blocks = [];
  let slotCount = SLOTS_PER_DAY;
  let blocksLeft = BLOCKS_PER_DAY;
  while (blocksLeft > 0) {
    if (blockEndsHere[slotCount][blocksLeft]) {
      slotCount -= SLOTS_PER_BLOCK;
      blocks.unshift(slotCount);
      blocksLeft--;
    } else {
      slotCount--;
    }
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Text formatting
// ---------------------------------------------------------------------------

function formatEuros(amount) {
  const sign = amount < 0 ? "-€" : "€";
  return sign + Math.round(Math.abs(amount)).toLocaleString("en-GB");
}

function formatSlotTime(slot) {
  const hours = String(Math.floor(slot / SLOTS_PER_HOUR)).padStart(2, "0");
  const minutes = String((slot % SLOTS_PER_HOUR) * 15).padStart(2, "0");
  return `${hours}:${minutes}`;
}

// Joins back-to-back blocks, for example "00:00 to 05:00, 13:00 to 14:00".
function formatTimeRanges(blocks) {
  const ranges = [];
  for (const blockStart of [...blocks].sort((a, b) => a - b)) {
    const blockEnd = blockStart + SLOTS_PER_BLOCK;
    const previous = ranges[ranges.length - 1];
    if (previous && previous.end === blockStart) previous.end = blockEnd;
    else ranges.push({ start: blockStart, end: blockEnd });
  }
  return ranges
    .map(({ start, end }) => `${formatSlotTime(start)} to ${formatSlotTime(end)}`)
    .join(", ");
}

// ---------------------------------------------------------------------------
// Placing and removing blocks
// ---------------------------------------------------------------------------

function showMessage(text) {
  getElement("why").textContent = text;
}

// Finds a free one-hour position that covers the slot, centred on it if it can be.
function findFreeBlockStart(slot) {
  const candidates = [-2, -1, -3, 0].map((offset) =>
    Math.min(LAST_BLOCK_START, Math.max(0, slot + offset)),
  );

  return candidates.find(
    (start) =>
      isSlotInBlock(slot, start) && !playerBlocks.some((other) => doBlocksOverlap(start, other)),
  );
}

// Removes the block that covers the slot, or adds one there. Returns why it
// could not, or "" if it could.
function addOrRemoveBlockAt(slot) {
  const existingIndex = playerBlocks.findIndex((start) => isSlotInBlock(slot, start));

  if (existingIndex >= 0) {
    playerBlocks.splice(existingIndex, 1);
  } else if (playerBlocks.length >= BLOCKS_PER_DAY) {
    return "All six blocks are placed. Tap one to move it.";
  } else {
    const start = findFreeBlockStart(slot);
    if (start === undefined) return "Not enough room for a full hour there.";
    playerBlocks.push(start);
  }

  isSolverShown = false; // the schedule changed
  return "";
}

function toggleBlockAt(slot) {
  const message = addOrRemoveBlockAt(slot);
  // Playback needs all six blocks. Without this, removing one mid-playback
  // would leave it running behind a disabled Stop button.
  if (playerBlocks.length < BLOCKS_PER_DAY) stopPlayback();
  // Render even when nothing changed, so the cursor follows the click.
  render();
  showMessage(message);
}

// ---------------------------------------------------------------------------
// Chart
// ---------------------------------------------------------------------------

function getPlotWidth() {
  return chartWidth - CHART_LEFT - CHART_RIGHT_PADDING;
}

// Functions that turn slots, prices and loads into chart coordinates.
function createScales() {
  const slotWidth = getPlotWidth() / SLOTS_PER_DAY;
  const maxPrice = Math.ceil(Math.max(...today.prices) / 50) * 50;
  const minPrice = Math.min(0, Math.floor(Math.min(...today.prices) / 50) * 50);
  const maxLoad = Math.ceil(today.sitePeak + BATCH_POWER_MW);

  return {
    slotWidth,
    minPrice,
    maxPrice,
    maxLoad,
    slotToX: (slot) => CHART_LEFT + slot * slotWidth,
    priceToY: (price) =>
      PLOT_TOP + ((maxPrice - price) / (maxPrice - minPrice)) * PRICE_PANEL_HEIGHT,
    loadToY: (load) => LOAD_PANEL_BOTTOM - (load / maxLoad) * LOAD_PANEL_HEIGHT,
  };
}

function svgText(x, y, content, anchor = "start") {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}">${content}</text>`;
}

function svgRect(x, y, width, height, fill, extraAttributes = "") {
  return `<rect x="${x}" y="${y}" width="${Math.max(0, width)}" height="${Math.max(0, height)}" fill="${fill}" ${extraAttributes}/>`;
}

function svgGridLine(y) {
  return `<line x1="${CHART_LEFT}" x2="${chartWidth - CHART_RIGHT_PADDING}" y1="${y}" y2="${y}" stroke="var(--line)" />`;
}

function drawAxes({ minPrice, maxPrice, maxLoad, priceToY, loadToY }) {
  const drawTick = (y, label) =>
    svgGridLine(y) + svgText(CHART_LEFT - AXIS_LABEL_GAP, y + 4, label, "end");

  let svg = svgText(0, PRICE_TITLE_Y, "Price, €/MWh") + svgText(0, LOAD_TITLE_Y, "Load, MW");
  for (const price of [minPrice, (maxPrice + minPrice) / 2, maxPrice]) {
    svg += drawTick(priceToY(price), Math.round(price));
  }
  for (const load of [0, maxLoad / 2, maxLoad]) {
    svg += drawTick(loadToY(load), Number(load.toFixed(1)));
  }
  return svg;
}

// The faint columns behind the player's blocks.
function drawBlockHighlights({ slotToX, slotWidth }) {
  return playerBlocks
    .map((start) =>
      svgRect(
        slotToX(start),
        PLOT_TOP,
        slotWidth * SLOTS_PER_BLOCK,
        LOAD_PANEL_BOTTOM - PLOT_TOP,
        "var(--you)",
        'opacity=".13"',
      ),
    )
    .join("");
}

function drawLoadBars({ slotToX, slotWidth, loadToY }) {
  let svg = "";
  for (let slot = 0; slot < SLOTS_PER_DAY; slot++) {
    const x = slotToX(slot);
    const siteTop = loadToY(today.siteLoad[slot]);
    svg += svgRect(x, siteTop, slotWidth - 1, LOAD_PANEL_BOTTOM - siteTop, "var(--base)");

    if (isSlotScheduled(slot, playerBlocks)) {
      const batchTop = loadToY(today.siteLoad[slot] + BATCH_POWER_MW);
      svg += svgRect(x, batchTop, slotWidth - 1, siteTop - batchTop - 1, "var(--you)");
    }
  }
  return svg;
}

function drawPeakLine({ loadToY }) {
  const right = chartWidth - CHART_RIGHT_PADDING;
  const y = loadToY(today.sitePeak);
  return (
    `<line x1="${CHART_LEFT}" x2="${right}" y1="${y}" y2="${y}" stroke="var(--ink)" stroke-dasharray="4 4" opacity=".6"/>` +
    svgText(right, y - 4, "peak without batch", "end")
  );
}

function drawPriceLine({ slotToX, priceToY }) {
  const path = today.prices
    .map((price, slot) => {
      const command = slot === 0 ? "M" : "L";
      return `${command}${slotToX(slot)} ${priceToY(price)}H${slotToX(slot + 1)}`;
    })
    .join("");
  return `<path d="${path}" fill="none" stroke="var(--price)" stroke-width="2"/>`;
}

// The "You" and "Solver" timelines under the chart.
function drawScheduleTracks({ slotToX, slotWidth }) {
  const drawTrack = (label, y, blocks, color) =>
    svgText(0, y + TRACK_LABEL_BASELINE, label) +
    svgRect(CHART_LEFT, y, getPlotWidth(), TRACK_HEIGHT, "var(--card)") +
    blocks
      .map((start) =>
        svgRect(slotToX(start) + 1, y, slotWidth * SLOTS_PER_BLOCK - 2, TRACK_HEIGHT, color, 'rx="3"'),
      )
      .join("");

  const solverBlocks = isSolverShown ? today.solverSchedule.blocks : [];
  return (
    drawTrack("You", PLAYER_TRACK_Y, playerBlocks, "var(--you)") +
    drawTrack("Solver", SOLVER_TRACK_Y, solverBlocks, "var(--best)")
  );
}

function drawTimeLabels({ slotToX }) {
  const hourStep = chartWidth < NARROW_CHART_WIDTH ? 6 : 3;
  let svg = "";
  for (let hour = 0; hour <= 24; hour += hourStep) {
    let anchor = "middle";
    if (hour === 0) anchor = "start";
    if (hour === 24) anchor = "end";

    const label = `${String(hour).padStart(2, "0")}:00`;
    svg += svgText(slotToX(hour * SLOTS_PER_HOUR), TIME_LABELS_Y, label, anchor);
  }
  return svg;
}

// Highlights the slot being played, or the keyboard cursor.
function drawSlotMarker({ slotToX, slotWidth }) {
  let markedSlot = -1;
  if (playbackSlot >= 0) markedSlot = playbackSlot;
  else if (isChartFocused) markedSlot = keyboardCursorSlot;

  if (markedSlot < 0) return "";
  return svgRect(slotToX(markedSlot), PLOT_TOP, slotWidth, PLOT_HEIGHT, "var(--ink)", 'opacity=".25"');
}

function renderChart() {
  chartWidth = chart.clientWidth || DEFAULT_CHART_WIDTH;
  chart.setAttribute("viewBox", `0 0 ${chartWidth} ${CHART_HEIGHT}`);
  chart.setAttribute("height", CHART_HEIGHT);

  const scales = createScales();
  const layers = [
    drawAxes,
    drawBlockHighlights,
    drawLoadBars,
    drawPeakLine,
    drawPriceLine,
    drawScheduleTracks,
    drawTimeLabels,
    drawSlotMarker,
  ].map((draw) => draw(scales));

  // Everything inside the chart is rebuilt on each render, and a render can
  // happen while the mouse button is down: when the chart takes focus, and at
  // every step of playback. If the shape a click started on is replaced before
  // the button comes up, the browser drops the click. So the shapes ignore the
  // pointer, and every click lands on the <svg> itself, which is never replaced.
  chart.innerHTML = `<g pointer-events="none">${layers.join("")}</g>`;
}

// ---------------------------------------------------------------------------
// Scores and explanation
// ---------------------------------------------------------------------------

function formatCostSplit({ energyCost, peakCost }) {
  return `energy ${formatEuros(energyCost)} + peak ${formatEuros(peakCost)}`;
}

function renderStats(playerCost) {
  const hasAllBlocks = playerBlocks.length >= BLOCKS_PER_DAY;

  getElement("mine").textContent = formatEuros(playerCost.totalCost);
  getElement("split").textContent = formatCostSplit(playerCost);
  getElement("count").textContent = `${playerBlocks.length} / ${BLOCKS_PER_DAY}`;
  getElement("daylabel").textContent = `Day ${dayNumber}`;
  getElement("reveal").disabled = !hasAllBlocks;
  getElement("play").disabled = !hasAllBlocks;

  let solverTotal = "?";
  let solverNote = hasAllBlocks ? "ready when you are" : "place all six first";
  if (isSolverShown) {
    solverTotal = formatEuros(today.solverSchedule.totalCost);
    solverNote = formatCostSplit(today.solverSchedule);
  }
  getElement("best").textContent = solverTotal;
  getElement("bsplit").textContent = solverNote;
}

// For example "you paid €6 more for energy". Empty if the difference is tiny.
function describeDifference(difference, purpose) {
  if (Math.abs(difference) < 0.5) return "";
  const comparison = difference > 0 ? "more" : "less";
  return `you paid ${formatEuros(Math.abs(difference))} ${comparison} ${purpose}`;
}

function renderExplanation(playerCost) {
  const solver = today.solverSchedule;
  const gap = playerCost.totalCost - solver.totalCost;

  const differences = [
    describeDifference(playerCost.energyCost - solver.energyCost, "for energy"),
    describeDifference(playerCost.peakCost - solver.peakCost, "for raising the peak"),
  ]
    .filter(Boolean)
    .join(", and ");

  const verdict =
    gap < 0.5
      ? "<b>You matched the solver.</b> No cheaper schedule exists for this day."
      : `<b>The solver is ${formatEuros(gap)} cheaper.</b> Compared with it, ${differences}.`;
  const solverTimes = `<span class="mute">Solver runs: ${formatTimeRanges(solver.blocks)}.</span>`;

  getElement("why").innerHTML = `${verdict}<br>${solverTimes}`;
}

function render() {
  if (!today) return; // the game has not started yet

  const playerCost = getScheduleCost(today, playerBlocks);
  renderChart();
  renderStats(playerCost);
  if (isSolverShown) renderExplanation(playerCost);
}

// ---------------------------------------------------------------------------
// Playing the schedule as a rhythm
// ---------------------------------------------------------------------------

function playTone(frequency, duration, volume, waveform) {
  const oscillator = audioContext.createOscillator();
  const gain = audioContext.createGain();
  const now = audioContext.currentTime;

  oscillator.type = waveform;
  oscillator.frequency.setValueAtTime(frequency, now);
  // Sine tones drop in pitch, which makes them sound like a drum.
  if (waveform === "sine") {
    oscillator.frequency.exponentialRampToValueAtTime(frequency / 3, now + duration);
  }
  gain.gain.setValueAtTime(volume, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

  oscillator.connect(gain).connect(audioContext.destination);
  oscillator.start(now);
  oscillator.stop(now + duration);
}

// Every other slot: a note that follows the price, plus a drum beat
// when one of the player's blocks is running.
function playSlotSound(slot) {
  if (slot % 2 !== 0) return;
  playTone(220 + today.prices[slot] * 3, 0.07, 0.06, "triangle");
  if (isSlotScheduled(slot, playerBlocks)) {
    playTone(150, 0.16, 0.4, "sine");
  }
}

function stopPlayback() {
  clearInterval(playbackTimer);
  playbackTimer = null;
  playbackSlot = -1;
  getElement("play").textContent = "Play the rhythm";
}

function startPlayback() {
  try {
    audioContext = audioContext || new AudioContext();
    audioContext.resume();
  } catch (error) {
    audioContext = null; // no sound, but the playhead still moves
  }

  getElement("play").textContent = "Stop";
  playbackSlot = -1;
  playbackTimer = setInterval(() => {
    playbackSlot++;
    if (playbackSlot >= SLOTS_PER_DAY) stopPlayback();
    else if (audioContext) playSlotSound(playbackSlot);
    render();
  }, PLAYBACK_STEP_MS);
}

function togglePlayback() {
  if (playbackTimer) {
    stopPlayback();
    render();
  } else {
    startPlayback();
  }
}

// ---------------------------------------------------------------------------
// Buttons, pointer and keyboard
// ---------------------------------------------------------------------------

function isValidSlot(slot) {
  return slot >= 0 && slot < SLOTS_PER_DAY;
}

function getSlotFromPointer(event) {
  const bounds = chart.getBoundingClientRect();
  const x = ((event.clientX - bounds.left) / bounds.width) * chartWidth;
  return Math.floor((x - CHART_LEFT) / (getPlotWidth() / SLOTS_PER_DAY));
}

// A press moves the keyboard cursor at once. This happens before the chart
// takes focus, so the cursor that appears on focus is already under the pointer.
function handleChartPointerDown(event) {
  const slot = getSlotFromPointer(event);
  if (isValidSlot(slot)) keyboardCursorSlot = slot;
}

function handleChartClick(event) {
  const slot = getSlotFromPointer(event);
  if (!isValidSlot(slot)) return;
  keyboardCursorSlot = slot;
  toggleBlockAt(slot);
}

// Arrows move by 15 minutes (one hour with Shift). Enter or Space places a block.
function handleChartKeydown(event) {
  const step = event.shiftKey ? SLOTS_PER_HOUR : 1;

  switch (event.key) {
    case "ArrowLeft":
      keyboardCursorSlot = Math.max(0, keyboardCursorSlot - step);
      break;
    case "ArrowRight":
      keyboardCursorSlot = Math.min(SLOTS_PER_DAY - 1, keyboardCursorSlot + step);
      break;
    case "Enter":
    case " ":
      event.preventDefault();
      toggleBlockAt(keyboardCursorSlot);
      return;
    default:
      return;
  }

  event.preventDefault();
  render();
}

// The keyboard cursor is only shown while the chart has focus.
function setChartFocused(isFocused) {
  isChartFocused = isFocused;
  render();
}

function revealSolver() {
  isSolverShown = true;
  render();
}

function resetSchedule() {
  stopPlayback();
  playerBlocks = [];
  isSolverShown = false;
  showMessage("");
}

function clearBlocks() {
  resetSchedule();
  render();
}

function goToNextDay() {
  resetSchedule();
  dayNumber++;
  today = generateDay(dayNumber);
  render();
}

chart.addEventListener("pointerdown", handleChartPointerDown);
chart.addEventListener("click", handleChartClick);
chart.addEventListener("keydown", handleChartKeydown);
chart.addEventListener("focus", () => setChartFocused(true));
chart.addEventListener("blur", () => setChartFocused(false));
getElement("play").addEventListener("click", togglePlayback);
getElement("reveal").addEventListener("click", revealSolver);
getElement("clear").addEventListener("click", clearBlocks);
getElement("next").addEventListener("click", goToNextDay);
window.addEventListener("resize", render);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

function startGame(savedState) {
  if (savedState && savedState.day) {
    dayNumber = savedState.day;
    playerBlocks = savedState.blocks || [];
    isSolverShown = Boolean(savedState.revealed);
  }
  today = generateDay(dayNumber);
  render();
}

// On claude.ai, keep the game in progress when the page reloads.
// Elsewhere window.claude does not exist and the game just starts fresh.
window.claude?.hot?.snapshot(() => ({
  day: dayNumber,
  blocks: playerBlocks,
  revealed: isSolverShown,
}));
if (window.claude?.hot?.ready) window.claude.hot.ready(startGame);
else startGame(window.claude?.hot?.data ?? {});
