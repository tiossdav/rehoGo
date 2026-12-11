// Builds the first batch of the design system inside the open Figma file.
// Run once on an empty file. No network access.

// name: [hex, note]
const COLOURS = {
  'base/ink': ['#0E1116'],
  'base/ink-2': ['#1B2028'],
  'base/violet': ['#5B2EFF'],
  'base/violet-tint': ['#EEE9FF'],
  'base/lime': ['#C8F03C'],
  'base/lime-pressed': ['#B2D92B', 'Added: not in brief'],
  'base/white': ['#FFFFFF'],
  'light/bg': ['#F7F5F0'],
  'light/surface': ['#FFFFFF'],
  'light/text': ['#0E1116'],
  'light/muted': ['#5B6170'],
  'light/line': ['#E6E2D9'],
  'light/link': ['#5B2EFF'],
  'status/success': ['#12805C', 'Use on white only'],
  'status/warning': ['#B25E09', 'Use on white only'],
  'status/danger': ['#D92D20', 'Use on white only'],
  'dark/bg': ['#0E1116'],
  'dark/surface': ['#1B2028'],
  'dark/text': ['#FFFFFF'],
  'dark/muted': ['#A9B0BF', 'Added: not in brief'],
  'dark/line': ['#2C333F', 'Added: not in brief'],
  'dark/link': ['#A78BFF', 'Added: not in brief']
};
const SPACING = [4, 8, 12, 16, 20, 24, 32, 40, 48];
const RADIUS = { control: 12, card: 16, sheet: 20, pill: 999 };

// name, size, line height, weight, upper case
const TYPE = [
  ['mobile/display', 32, 40, 'Bold'],
  ['mobile/title', 24, 32, 'Bold'],
  ['mobile/heading', 18, 24, 'SemiBold'],
  ['mobile/body', 16, 24, 'Regular'],
  ['mobile/button', 16, 24, 'Bold'],
  ['mobile/label', 14, 20, 'SemiBold'],
  ['mobile/caption', 13, 18, 'Medium'],
  ['desktop/title', 24, 32, 'Bold'],
  ['desktop/cell', 14, 20, 'Regular'],
  ['desktop/header', 12, 16, 'Bold', true]
];

const vars = {};
const numbers = {};
const styles = {};
const fonts = {};

function rgb(hex) {
  return {
    r: parseInt(hex.slice(1, 3), 16) / 255,
    g: parseInt(hex.slice(3, 5), 16) / 255,
    b: parseInt(hex.slice(5, 7), 16) / 255
  };
}

function paint(name) {
  const base = { type: 'SOLID', color: rgb(COLOURS[name][0]) };
  return figma.variables.setBoundVariableForPaint(base, 'color', vars[name]);
}

async function loadFonts() {
  const all = await figma.listAvailableFontsAsync();
  let family = 'Manrope';
  if (!all.some(f => f.fontName.family === family)) family = 'Inter';
  const wanted = ['Regular', 'Medium', 'SemiBold', 'Bold'];
  for (const weight of wanted) {
    const found = all.find(f => f.fontName.family === family &&
      f.fontName.style.replace(/ /g, '') === weight);
    if (!found) throw new Error('Missing font: ' + family + ' ' + weight);
    fonts[weight] = found.fontName;
    await figma.loadFontAsync(found.fontName);
  }
  return family;
}

function makeVariables() {
  const colour = figma.variables.createVariableCollection('Colour');
  for (const name of Object.keys(COLOURS)) {
    const v = figma.variables.createVariable(name, colour, 'COLOR');
    v.setValueForMode(colour.modes[0].modeId, rgb(COLOURS[name][0]));
    if (COLOURS[name][1]) v.description = COLOURS[name][1];
    vars[name] = v;
  }
  const size = figma.variables.createVariableCollection('Size');
  const add = (name, value) => {
    const v = figma.variables.createVariable(name, size, 'FLOAT');
    v.setValueForMode(size.modes[0].modeId, value);
    numbers[name] = v;
  };
  SPACING.forEach(n => add('space/' + n, n));
  Object.keys(RADIUS).forEach(k => add('radius/' + k, RADIUS[k]));
}

function makeTextStyles() {
  for (const [name, size, line, weight, upper] of TYPE) {
    const s = figma.createTextStyle();
    s.name = name;
    s.fontName = fonts[weight];
    s.fontSize = size;
    s.lineHeight = { unit: 'PIXELS', value: line };
    if (upper) s.textCase = 'UPPER';
    styles[name] = s;
  }
}

async function text(chars, style, colour) {
  const t = figma.createText();
  t.fontName = fonts.Regular;
  await t.setTextStyleIdAsync(styles[style].id);
  t.characters = chars;
  t.fills = [paint(colour)];
  return t;
}

function stack(node, direction, gap, padX, padY) {
  node.layoutMode = direction;
  node.itemSpacing = gap;
  node.paddingLeft = node.paddingRight = padX || 0;
  node.paddingTop = node.paddingBottom = padY || 0;
  node.primaryAxisSizingMode = 'AUTO';
  node.counterAxisSizingMode = 'AUTO';
  node.fills = [];
  return node;
}

function round(node, key) {
  for (const corner of ['topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius']) {
    node.setBoundVariable(corner, numbers['radius/' + key]);
  }
}

function outline(node, colour, weight) {
  node.strokes = [paint(colour)];
  node.strokeWeight = weight;
}

// Fixed width, height follows content.
function fixedWidth(node, width) {
  node.resize(width, Math.max(node.height, 1));
  if (node.layoutMode === 'VERTICAL') {
    node.counterAxisSizingMode = 'FIXED';
    node.primaryAxisSizingMode = 'AUTO';
  } else {
    node.primaryAxisSizingMode = 'FIXED';
    node.counterAxisSizingMode = 'AUTO';
  }
}

function variantGrid(components, name, columns, cellW, cellH, parent, dark) {
  const set = figma.combineAsVariants(components, parent);
  set.name = name;
  components.forEach((c, i) => {
    c.x = 24 + (i % columns) * cellW;
    c.y = 24 + Math.floor(i / columns) * cellH;
  });
  const rows = Math.ceil(components.length / columns);
  set.resizeWithoutConstraints(48 + columns * cellW, 48 + rows * cellH);
  set.fills = [paint(dark ? 'dark/bg' : 'light/bg')];
  return set;
}

// Lets designers edit text from the right-hand panel.
function textProperty(set, propName, layerName, fallback) {
  const key = set.addComponentProperty(propName, 'TEXT', fallback);
  set.findAll(n => n.type === 'TEXT' && n.name === layerName).forEach(n => {
    n.componentPropertyReferences = { characters: key };
  });
}

async function buttons(parent) {
  const types = {
    Primary: { fill: 'base/lime', pressed: 'base/lime-pressed', label: 'base/ink', focus: 'base/ink' },
    Secondary: { fill: 'light/surface', pressed: 'light/line', label: 'light/text', stroke: 'light/text', focus: 'base/violet' },
    Tertiary: { fill: null, pressed: 'base/violet-tint', label: 'light/link', focus: 'base/violet' },
    Destructive: { fill: 'light/surface', pressed: 'light/line', label: 'status/danger', stroke: 'status/danger', focus: 'base/violet' }
  };
  const list = [];
  for (const app of [['Customer', 56], ['Partner', 60]]) {
    for (const type of Object.keys(types)) {
      for (const state of ['Default', 'Pressed', 'Loading', 'Disabled', 'Focus']) {
        const t = types[type];
        const c = figma.createComponent();
        c.name = 'Type=' + type + ', State=' + state + ', App=' + app[0];
        stack(c, 'HORIZONTAL', 8, 24, 0);
        c.primaryAxisAlignItems = 'CENTER';
        c.counterAxisAlignItems = 'CENTER';
        c.resize(280, app[1]);
        c.primaryAxisSizingMode = 'FIXED';
        c.counterAxisSizingMode = 'FIXED';
        round(c, 'control');
        let fill = state === 'Pressed' ? t.pressed : t.fill;
        let label = t.label;
        if (state === 'Disabled') { fill = 'light/line'; label = 'light/muted'; }
        if (fill) c.fills = [paint(fill)];
        if (t.stroke && state !== 'Disabled') outline(c, t.stroke, 1.5);
        if (state === 'Focus') { outline(c, t.focus, 3); c.strokeAlign = 'OUTSIDE'; }
        const words = state === 'Loading' ? 'Please wait…' : 'Continue';
        const lab = await text(words, 'mobile/button', label);
        lab.name = state === 'Loading' ? 'Loading label' : 'Label';
        c.appendChild(lab);
        list.push(c);
      }
    }
  }
  const set = variantGrid(list, 'Button', 5, 304, 84, parent);
  textProperty(set, 'Label', 'Label', 'Continue');
  return set;
}

async function inputs(parent) {
  const list = [];
  for (const state of ['Default', 'Focus', 'Filled', 'Error', 'Disabled']) {
    const c = figma.createComponent();
    c.name = 'State=' + state;
    stack(c, 'VERTICAL', 8);
    fixedWidth(c, 320);
    const label = await text('Receiver name', 'mobile/label', 'light/text');
    label.name = 'Label';
    c.appendChild(label);
    const box = stack(figma.createFrame(), 'HORIZONTAL', 8, 16, 0);
    box.name = 'Field';
    box.counterAxisAlignItems = 'CENTER';
    box.fills = [paint(state === 'Disabled' ? 'light/line' : 'light/surface')];
    round(box, 'control');
    if (state === 'Focus') outline(box, 'base/violet', 2);
    else if (state === 'Error') outline(box, 'status/danger', 2);
    else outline(box, 'light/line', 1);
    c.appendChild(box);
    box.resize(320, 56);
    box.primaryAxisSizingMode = 'FIXED';
    box.counterAxisSizingMode = 'FIXED';
    const empty = state === 'Default' || state === 'Disabled';
    const value = await text(empty ? 'Enter full name' : 'Chidinma Okafor', 'mobile/body', empty ? 'light/muted' : 'light/text');
    value.name = 'Value';
    box.appendChild(value);
    if (state === 'Error') {
      c.appendChild(await text('! Error: enter the receiver’s name', 'mobile/caption', 'status/danger'));
    }
    list.push(c);
  }
  const set = variantGrid(list, 'Text input', 5, 344, 140, parent);
  set.fills = [paint('light/surface')];
  textProperty(set, 'Label', 'Label', 'Receiver name');
  return set;
}

// Status always has an icon and a word, never colour alone.
async function badges(parent) {
  const kinds = [
    ['Live', 'base/violet', '<circle cx="8" cy="8" r="4" fill="C"/><circle cx="8" cy="8" r="7" stroke="C" stroke-width="1.5"/>'],
    ['Completed', 'status/success', '<path d="M3 8.5l3 3 7-7" stroke="C" stroke-width="2"/>'],
    ['Cancelled', 'light/muted', '<path d="M4 4l8 8M12 4l-8 8" stroke="C" stroke-width="2"/>'],
    ['Pending', 'status/warning', '<circle cx="8" cy="8" r="6.5" stroke="C" stroke-width="1.5"/><path d="M8 4.5V8l2.5 1.5" stroke="C" stroke-width="1.5"/>'],
    ['Offline', 'light/muted', '<path d="M2 14L14 2M3 7a7 7 0 0 1 6-2M6 10a3.5 3.5 0 0 1 3-.5" stroke="C" stroke-width="1.5"/>'],
    ['Failed', 'status/danger', '<path d="M8 2l7 12H1z" stroke="C" stroke-width="1.5"/><path d="M8 7v3M8 11.5v1" stroke="C" stroke-width="1.5"/>']
  ];
  const list = [];
  for (const [word, colour, shape] of kinds) {
    const c = figma.createComponent();
    c.name = 'Status=' + word;
    stack(c, 'HORIZONTAL', 4, 12, 4);
    c.counterAxisAlignItems = 'CENTER';
    c.fills = [paint('light/surface')];
    outline(c, 'light/line', 1);
    round(c, 'pill');
    const svg = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      shape.split('"C"').join('"' + COLOURS[colour][0] + '"') + '</svg>';
    const icon = figma.createNodeFromSvg(svg);
    icon.name = 'Icon';
    icon.fills = [];
    c.appendChild(icon);
    c.appendChild(await text(word, 'mobile/caption', colour));
    list.push(c);
  }
  return variantGrid(list, 'Status badge', 6, 150, 48, parent);
}

async function chips(parent) {
  const list = [];
  for (const selected of ['No', 'Yes']) {
    const c = figma.createComponent();
    c.name = 'Selected=' + selected;
    stack(c, 'HORIZONTAL', 8, 16, 0);
    c.counterAxisAlignItems = 'CENTER';
    c.resize(c.width, 48);
    c.primaryAxisSizingMode = 'AUTO';
    c.counterAxisSizingMode = 'FIXED';
    round(c, 'pill');
    const on = selected === 'Yes';
    c.fills = [paint(on ? 'base/violet-tint' : 'light/surface')];
    outline(c, on ? 'base/violet' : 'light/line', on ? 2 : 1);
    const lab = await text(on ? '✓ Open market' : 'Open market', 'mobile/label', 'light/text');
    lab.name = on ? 'Selected label' : 'Label';
    c.appendChild(lab);
    list.push(c);
  }
  return variantGrid(list, 'Chip', 2, 180, 72, parent);
}

async function feeRow(card, left, right, strong) {
  const row = stack(figma.createFrame(), 'HORIZONTAL', 12);
  row.name = left;
  card.appendChild(row);
  row.layoutSizingHorizontal = 'FILL';
  row.primaryAxisAlignItems = 'SPACE_BETWEEN';
  const style = strong ? 'mobile/heading' : 'mobile/body';
  row.appendChild(await text(left, style, strong ? 'light/text' : 'light/muted'));
  const amount = await text(right, style, 'light/text');
  row.appendChild(amount);
}

async function feeBreakdowns(parent) {
  const data = {
    'With buffer': [['Item estimate', '₦24,500'], ['Buffer (10%)', '₦2,450'], ['Service fee', '₦1,800'], ['Delivery fee', '₦1,500'], ['Total to pay', '₦30,250']],
    'Without buffer': [['Delivery fee', '₦2,600'], ['Booking fee', '₦200'], ['Total to pay', '₦2,800']]
  };
  const list = [];
  for (const kind of Object.keys(data)) {
    const c = figma.createComponent();
    c.name = 'Type=' + kind;
    stack(c, 'VERTICAL', 12, 16, 16);
    fixedWidth(c, 350);
    c.fills = [paint('light/surface')];
    outline(c, 'light/line', 1);
    round(c, 'card');
    const rows = data[kind];
    for (let i = 0; i < rows.length; i++) {
      await feeRow(c, rows[i][0], rows[i][1], i === rows.length - 1);
    }
    c.appendChild(await text('Illustrative sample', 'mobile/caption', 'light/muted'));
    list.push(c);
  }
  return variantGrid(list, 'Fee breakdown', 2, 374, 270, parent);
}

async function assurance(parent) {
  const c = figma.createComponent();
  c.name = 'Assurance banner';
  stack(c, 'VERTICAL', 4, 16, 16);
  fixedWidth(c, 350);
  c.fills = [paint('base/violet-tint')];
  round(c, 'card');
  parent.appendChild(c);
  const title = await text('We hold your payment', 'mobile/heading', 'light/text');
  title.name = 'Title';
  c.appendChild(title);
  const body = await text('It is released only after delivery is confirmed. No cash on delivery.', 'mobile/body', 'light/text');
  body.name = 'Body';
  c.appendChild(body);
  body.layoutSizingHorizontal = 'FILL';
  body.textAutoResize = 'HEIGHT';
  textProperty(c, 'Title', 'Title', 'We hold your payment');
  return c;
}

async function swatches(parent) {
  const wrap = stack(figma.createFrame(), 'HORIZONTAL', 16);
  wrap.name = 'Swatches';
  parent.appendChild(wrap);
  wrap.resize(1500, 1);
  wrap.primaryAxisSizingMode = 'FIXED';
  wrap.counterAxisSizingMode = 'AUTO';
  wrap.layoutWrap = 'WRAP';
  wrap.counterAxisSpacing = 16;
  for (const name of Object.keys(COLOURS)) {
    const item = stack(figma.createFrame(), 'VERTICAL', 4);
    item.name = name;
    wrap.appendChild(item);
    const box = figma.createRectangle();
    box.resize(170, 80);
    box.cornerRadius = 12;
    box.fills = [paint(name)];
    outline(box, 'light/line', 1);
    item.appendChild(box);
    item.appendChild(await text(name, 'mobile/label', 'light/text'));
    item.appendChild(await text(COLOURS[name][0], 'mobile/caption', 'light/muted'));
  }
}

async function section(board, title, build) {
  const s = stack(figma.createFrame(), 'VERTICAL', 16);
  s.name = title;
  board.appendChild(s);
  s.appendChild(await text(title, 'mobile/title', 'light/text'));
  await build(s);
}

async function main() {
  const existing = await figma.variables.getLocalVariableCollectionsAsync();
  if (existing.some(c => c.name === 'Colour' || c.name === 'Size')) {
    figma.closePlugin('Stopped: this file already has Colour or Size variables. Use a new file.');
    return;
  }
  const family = await loadFonts();
  makeVariables();
  makeTextStyles();

  const board = stack(figma.createFrame(), 'VERTICAL', 64, 64, 64);
  board.name = 'Design system';
  board.fills = [paint('light/bg')];

  await section(board, 'Colour', swatches);
  await section(board, 'Type', async s => {
    for (const [name, size] of TYPE) {
      s.appendChild(await text(name + ' · ' + size + ' px · ₦30,250', name, 'light/text'));
    }
  });
  await section(board, 'Buttons', buttons);
  await section(board, 'Text inputs', inputs);
  await section(board, 'Status badges', badges);
  await section(board, 'Chips', chips);
  await section(board, 'Money', async s => {
    await feeBreakdowns(s);
    await assurance(s);
  });

  figma.viewport.scrollAndZoomIntoView([board]);
  figma.closePlugin('Design system created with ' + family + '.');
}

main().catch(err => figma.closePlugin('Failed: ' + err.message));
