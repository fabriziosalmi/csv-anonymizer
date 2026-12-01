/**
 * End to end, through the real UI code: a file is loaded, the button is clicked
 * and the CSV offered for download is read back. Only the browser is a stub.
 *
 * A valid IBAN must never come out, whatever its column is called. It used to be
 * checked only when the header matched no rule, so "value" (currency) and "data"
 * (date) let it through unchanged in Mild and Moderate.
 *
 * Run with: npm test
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');

function makeElement(id) {
    const handlers = {};
    return {
        id, value: '', checked: false, disabled: false, textContent: '', className: '', style: {}, href: '',
        classList: { add() {}, remove() {}, toggle() {} },
        addEventListener: (type, fn) => { handlers[type] = fn; },
        fire: (type, event) => handlers[type](event),
        querySelector: () => makeElement(id + '>child'),
        parentNode: { insertBefore() {} },
        setAttribute() {}, removeAttribute() {}, appendChild() {}, replaceChildren() {},
        createTHead: () => ({ insertRow: () => makeElement('tr') }),
        createTBody: () => ({ insertRow: () => makeElement('tr') }),
        insertCell: () => makeElement('td'),
    };
}

async function anonymize(csv, preset) {
    const elements = new Map();
    const el = id => { if (!elements.has(id)) elements.set(id, makeElement(id)); return elements.get(id); };
    let ready, written = null;
    el('csvDelimiter').value = ',';
    const context = {
        document: {
            addEventListener: (type, fn) => { if (type === 'DOMContentLoaded') ready = fn; },
            getElementById: el,
            createElement: () => makeElement('new'),
            querySelector: () => makeElement('q'),
            querySelectorAll: () => [],
        },
        window: {}, console: { log() {}, warn() {}, error() {} },
        setTimeout: (fn, ms) => setTimeout(fn, ms > 100 ? 0 : ms), clearTimeout,
        Blob: class { constructor(parts) { written = parts.join(''); } },
        URL: Object.assign(function (...a) { return new URL(...a); }, { createObjectURL: () => 'blob:', revokeObjectURL() {} }),
        URLSearchParams,
        encodeURIComponent,
        FileReader: class { readAsText(f) { this.onload({ target: { result: f.text } }); } },
    };
    context.window = context;
    vm.runInNewContext(SOURCE, context);
    await ready();

    for (const [id, v] of [['numberFuzzFactor', '0.1'], ['dateVariationDays', '10'], ['stringFuzzProbability', '0.3'], ['stringLightFuzzProbability', '0.1']]) el(id).value = v;
    el('fuzzPreset').value = preset;
    el('fuzzPreset').fire('change', { target: el('fuzzPreset') });
    await el('csvFile').fire('change', { target: { files: [{ name: 'x.csv', size: csv.length, type: 'text/csv', text: csv }] } });
    await el('fuzzButton').fire('click', {});
    if (written === null && el('downloadLink').href.startsWith('data:')) written = decodeURIComponent(el('downloadLink').href.replace(/^data:[^,]*,/, ''));
    return written;
}

const IBANS = ['IT60X0542811101000000123456', 'GB82 WEST 1234 5698 7654 32', 'DE89370400440532013000'];
const HEADERS = ['value', 'data', 'amount', 'importo', 'date', 'code', 'id', 'note', 'col4', 'email', 'url', 'address', 'latitude', 'reference'];
const ROUNDS = 20;

(async () => {
    let checks = 0, failures = 0;
    for (const preset of ['mild', 'moderate', 'aggressive']) {
        for (const header of HEADERS) {
            const rows = Array.from({ length: ROUNDS }, (_, i) => `"${IBANS[i % IBANS.length]}"`);
            const out = await anonymize([`"${header}"`, ...rows].join('\n'), preset);
            const cells = (out || '').trim().split('\n').slice(1).map(c => c.replace(/^"|"$/g, ''));
            const kept = cells.filter(c => IBANS.includes(c)).length;
            const redacted = cells.filter(c => c === 'REDACTED').length;
            checks++;
            if (cells.length !== ROUNDS || redacted !== ROUNDS) {
                failures++;
                console.error(`  FAIL  ${preset}, header "${header}": ${redacted}/${ROUNDS} redacted, ${kept} unchanged`);
            }
        }
        // Control: the same columns still treat ordinary values as before.
        const amount = await anonymize(['"value"', ...Array(ROUNDS).fill('"1000"')].join('\n'), preset);
        const cells = amount.trim().split('\n').slice(1).map(c => c.replace(/^"|"$/g, ''));
        const redacted = cells.filter(c => c === 'REDACTED').length;
        checks++;
        if (redacted !== (preset === 'aggressive' ? ROUNDS : 0)) {
            failures++;
            console.error(`  FAIL  ${preset}: an ordinary amount under "value" was redacted ${redacted}/${ROUNDS} times`);
        }
    }
    console.log(`IBAN end to end: ${checks - failures}/${checks} checks passed`);
    if (failures) process.exit(1);
})();
