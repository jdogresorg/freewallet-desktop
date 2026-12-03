import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

await import('../js/chart-compat.js');

const charts = globalThis.FreeWalletCharts;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86400000;

test('one trade in the window has no closest distance, even with a distant neighbour', () => {
    const lastYear = Date.UTC(2022, 7, 30), trade = Date.UTC(2023, 7, 30);
    assert.equal(charts.getWindowClosestDistance([lastYear, trade], Date.UTC(2023, 6, 30), trade), undefined);
});

test('closest distance only counts points inside the window', () => {
    const xs = [0, 10 * DAY, 13 * DAY, 20 * DAY, 21 * DAY];
    assert.equal(charts.getWindowClosestDistance(xs, 9 * DAY, 20 * DAY), 3 * DAY);
    assert.equal(charts.getWindowClosestDistance(xs, 0, 21 * DAY), DAY);
    assert.equal(charts.getWindowClosestDistance([5, 5, 9], 0, 10), 4);
    assert.equal(charts.getWindowClosestDistance([], 0, 10), undefined);
});

test('theme keeps charts light, px sized and Highcharts 6 styled', () => {
    const t = charts.getThemeOptions();
    assert.equal(t.palette.colorScheme, 'light');
    assert.equal(t.palette.colors[0], '#7cb5ec');
    assert.equal(t.palette.colors[1], '#434348');
    assert.match(t.chart.style.fontSize, /^\d+px$/);
    assert.match(t.xAxis.labels.style.fontSize, /^\d+px$/);
    assert.match(t.rangeSelector.inputStyle.fontSize, /^\d+px$/);
    assert.equal(t.lang.rangeSelectorFrom, 'From');
    assert.equal(t.lang.rangeSelectorTo, 'To');
    assert.equal(t.xAxis.dateTimeLabelFormats.day, '%e. %b');
    assert.equal(t.accessibility.enabled, false);
    assert.notEqual(charts.getThemeOptions(), t, 'each call returns a fresh object');
});

test('install applies the theme and the column hook once', () => {
    const calls = { setOptions: [], addEvent: [] };
    const Series = function(){};
    const hc = {
        Series,
        setOptions: (o) => calls.setOptions.push(o),
        addEvent: (cls, name, fn) => calls.addEvent.push([cls, name, fn])
    };
    assert.equal(charts.install(hc), true);
    assert.equal(charts.install(hc), false);
    assert.equal(calls.setOptions.length, 1);
    assert.equal(calls.setOptions[0].palette.colorScheme, 'light');
    assert.deepEqual(calls.addEvent.map(([cls, name]) => [cls === Series, name]), [[true, 'afterProcessData']]);
    assert.equal(charts.install(null), false);
});

test('the hook clears a distant-neighbour closest distance on cropped column series only', () => {
    const saved = globalThis.Highcharts;
    function Column(){}
    function Line(){}
    globalThis.Highcharts = { seriesTypes: { column: Column } };
    try {
        const make = (Type, cropped) => Object.assign(new Type(), {
            cropped,
            xAxis: { min: Date.UTC(2023, 6, 30), max: Date.UTC(2023, 7, 30) },
            getColumn: () => [Date.UTC(2022, 7, 30), Date.UTC(2023, 7, 30)],
            closestPointRange: 365 * DAY,
            basePointRange: 365 * DAY
        });
        const candle = make(Column, true), line = make(Line, true), whole = make(Column, false);
        charts.onAfterProcessData.call(candle);
        charts.onAfterProcessData.call(line);
        charts.onAfterProcessData.call(whole);
        assert.equal(candle.closestPointRange, undefined);
        assert.equal(candle.basePointRange, undefined);
        assert.equal(line.closestPointRange, 365 * DAY);
        assert.equal(whole.closestPointRange, 365 * DAY);
    } finally {
        globalThis.Highcharts = saved;
    }
});

test('index.html loads the compat file after Highcharts and drops the styled-mode stylesheet', () => {
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /node_modules\/highcharts\/css\/highcharts\.css/);
    const stock = html.indexOf('node_modules/highcharts/highstock.js'), compat = html.indexOf('js/chart-compat.js');
    assert.ok(stock > 0 && compat > stock, 'js/chart-compat.js loads after highstock.js');
});

test('Highcharts stays pinned to the version the column hook was checked against', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies.highcharts, '13.1.1', 'recheck js/chart-compat.js (afterProcessData hook) before changing Highcharts');
});
