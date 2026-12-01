#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs, promisify} from 'node:util';

const sourceUrl = 'https://raw.githubusercontent.com/immersive-translate/config/main/dist/default_config.json';
const limit = {rules: 2000, bytes: 2 * 1024 * 1024, list: 128, selector: 1024, path: 2048};
const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const tag = /^[a-z][a-z0-9-]*$/iu;
const controls = /[\u0000-\u001f\u007f]/u;
const selectorFields = {
    primary: ['selectors'],
    supplement: ['additionalSelectors', 'extraBlockSelectors', 'buildContainerSelectors'],
    atomic: ['atomicBlockSelectors', 'atomicBlockTags'],
    exclude: ['excludeSelectors', 'additionalExcludeSelectors', 'excludeTags', 'additionalExcludeTags'],
    protect: ['stayOriginalSelectors', 'additionalStayOriginalSelectors', 'stayOriginalTags', 'additionalStayOriginalTags'],
    watchIgnore: ['mutationExcludeSelectors'],
};

const list = value => Array.isArray(value) ? value : value == null ? [] : [value];
const unique = values => [...new Set(values)];
const hash = value => createHash('sha256').update(value).digest('hex');

function parsePattern(value) {
    if (typeof value !== 'string') return null;
    const match = /^(?:(?:https?|\*):\/\/)?([^/?#]+)(\/[^?#]*)?$/iu.exec(value.trim());
    if (!match) return null;
    const host = match[1].toLowerCase();
    const wildcard = host.startsWith('*.');
    const base = wildcard ? host.slice(2) : host;
    if (base.length > 253 || !domain.test(base)) return null;
    const path = match[2];
    if (path && (path.length > limit.path || /[\s\\]/u.test(path))) return null;
    return {host, base, wildcard, path: path === '/*' ? undefined : path};
}

function includesHost(pattern, base) {
    return pattern.base === base || (pattern.wildcard && base.endsWith('.' + pattern.base));
}

function matchGroups(rule, notes) {
    const positives = list(rule.matches).flatMap(value => {
        const pattern = parsePattern(value);
        if (pattern) return [pattern];
        notes.push({type: 'unsupported-match', value});
        return [];
    });
    const negatives = list(rule.excludeMatches).map(value => ({value, pattern: parsePattern(value)}));
    for (const {value, pattern} of negatives) {
        if (!pattern) notes.push({type: 'unsupported-exclusion', value});
    }
    // An unrepresentable negative may apply to any positive branch.
    if (negatives.some(({pattern}) => !pattern)) return [];

    const groups = new Map();
    for (const positive of positives) {
        if (!groups.has(positive.host)) groups.set(positive.host, []);
        groups.get(positive.host).push(positive);
    }
    const matches = [];
    for (const [host, patterns] of groups) {
        const positive = patterns[0];
        const paths = patterns.every(pattern => pattern.path) ? unique(patterns.map(pattern => pattern.path)) : [];
        const excludePaths = [];
        let omitHost = false;
        for (const {value, pattern: negative} of negatives) {
            const covers = includesHost(negative, positive.base) && (!positive.wildcard || negative.wildcard);
            if (covers && !negative.path) {
                omitHost = true;
                break;
            }
            if (covers) excludePaths.push(negative.path);
            else if (positive.wildcard && includesHost(positive, negative.base)) {
                // FluentRead applies exclusions to every host in a rule. A broader path
                // exclusion preserves the exception without adding it to other rules.
                if (negative.path) {
                    excludePaths.push(negative.path);
                    notes.push({type: 'exclusion-path-applies-to-wildcard', host, value});
                } else {
                    omitHost = true;
                    notes.push({type: 'cannot-exclude-subdomain', host, value});
                    break;
                }
            }
        }
        if (omitHost) continue;
        if (paths.length > limit.list || unique(excludePaths).length > limit.list) {
            notes.push({type: 'too-many-paths', host});
            continue;
        }
        if (positive.wildcard && !groups.has(positive.base)) {
            notes.push({type: 'wildcard-also-matches-root', host});
        }
        matches.push({hosts: [host], ...(paths.length && {paths}),
            ...(excludePaths.length && {excludePaths: unique(excludePaths)})});
    }
    return matches;
}

function siteValues(general, rule, field, notes) {
    const inherited = list(general[field]);
    const replacement = Object.hasOwn(rule, field);
    const additions = list(rule[field + '.add']);
    const removals = new Set(list(rule[field + '.remove']));
    if (inherited.some(value => removals.has(value))) {
        notes.push({type: 'inherited-selector-removal-not-portable', field, values: inherited.filter(value => removals.has(value))});
    }
    const configured = replacement ? list(rule[field]) : inherited;
    const effective = unique([...configured, ...additions]).filter(value => !removals.has(value));
    // Keep only the site's contribution. FluentRead has its own global rules.
    return replacement ? effective : effective.filter(value => !inherited.includes(value));
}

function siteSelectors(general, rule, fields, notes) {
    return unique(fields.flatMap(field => siteValues(general, rule, field, notes).flatMap(value => {
        if (typeof value === 'string') {
            const selector = value.trim();
            const isTag = field.endsWith('Tags');
            if (selector && selector.length <= limit.selector && !controls.test(selector) &&
                    (!isTag || tag.test(selector))) {
                return [isTag ? selector.toLowerCase() : selector];
            }
        }
        notes.push({type: 'invalid-selector-value', field, value});
        return [];
    })));
}

async function supportedSelectors(selectors, chrome) {
    const directory = await mkdtemp(join(tmpdir(), 'fluentread-rules-'));
    try {
        const page = join(directory, 'selectors.html');
        // Base64 keeps upstream selector text out of the HTML and JavaScript syntax.
        const encoded = Buffer.from(JSON.stringify(selectors)).toString('base64');
        await writeFile(page, `<!doctype html><meta charset="utf-8"><pre id="result"></pre><script>
const bytes = Uint8Array.from(atob("${encoded}"), letter => letter.charCodeAt(0))
const selectors = JSON.parse(new TextDecoder().decode(bytes))
const probe = document.createElement('div')
const invalid = []
for (const [index, selector] of selectors.entries()) {
try { probe.matches(selector) } catch { invalid.push(index) }
}
document.getElementById('result').textContent = JSON.stringify({count: selectors.length, invalid})
</script>`);
        const {stdout} = await promisify(execFile)(chrome, [
            '--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
            `--user-data-dir=${join(directory, 'profile')}`, '--dump-dom', pathToFileURL(page).href,
        ], {timeout: 30000, maxBuffer: 8 * 1024 * 1024});
        const result = /<pre id="result">(\{[^<]+\})<\/pre>/u.exec(stdout);
        if (!result) throw new Error('Chrome did not return selector validation results');
        const {count, invalid} = JSON.parse(result[1]);
        if (count !== selectors.length) throw new Error('Chrome returned an incomplete selector check');
        return new Set(invalid.map(index => selectors[index]));
    } finally {
        await rm(directory, {recursive: true, force: true});
    }
}

function ignoredFields(rule) {
    const mapped = Object.values(selectorFields).flat();
    return Object.keys(rule).filter(key => !['id', 'matches', 'excludeMatches', '_comment'].includes(key) &&
        !mapped.some(field => [field, field + '.add', field + '.remove'].includes(key)));
}

function makeRecipe(groups, invalid, notes) {
    const usable = group => {
        for (const selector of groups[group]) {
            if (invalid.has(selector)) notes.push({type: 'invalid-css-in-chrome', group, selector});
        }
        return groups[group].filter(selector => !invalid.has(selector));
    };
    const atomic = usable('atomic');
    const supplemental = unique([...usable('primary'), ...usable('supplement')])
        .filter(selector => !atomic.includes(selector));
    const content = [];
    for (const [selectors, isAtomic] of [[atomic, true], [supplemental, false]]) {
        for (let index = 0; index < selectors.length; index += limit.list) {
            content.push({css: selectors.slice(index, index + limit.list), resolve: 'closest', atomic: isAtomic});
        }
    }
    if (content.length > limit.list) throw new Error('A site rule exceeds FluentRead’s content group limit');
    const recipe = {mode: 'augment'};
    if (content.length) recipe.content = content;
    for (const field of ['exclude', 'protect', 'watchIgnore']) {
        const selectors = usable(field);
        if (selectors.length > limit.list) notes.push({type: 'selector-list-truncated', field, count: selectors.length});
        if (selectors.length) recipe[field] = selectors.slice(0, limit.list);
    }
    return recipe;
}

async function writeJson(file, value) {
    const data = JSON.stringify(value, null, 2) + '\n';
    await mkdir(dirname(file), {recursive: true});
    const temporary = join(dirname(file), `.${process.pid}-${hash(file).slice(0, 10)}.tmp`);
    try {
        await writeFile(temporary, data, {flag: 'wx'});
        await rename(temporary, file);
    } finally {
        await rm(temporary, {force: true});
    }
}

async function downloadSource() {
    const response = await fetch(sourceUrl, {signal: AbortSignal.timeout(30000)});
    if (!response.ok) throw new Error(`Could not download default_config.json: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
}

async function main() {
    const {values} = parseArgs({options: {
        input: {type: 'string'}, output: {type: 'string', default: 'fluentread-rules.json'},
        report: {type: 'string', default: 'conversion-report.json'}, chrome: {type: 'string'},
        help: {type: 'boolean', short: 'h'},
    }});
    if (values.help) {
        console.log('node convert.mjs [--input default_config.json] [--output fluentread-rules.json] [--report conversion-report.json] [--chrome /path/to/chrome]');
        return;
    }
    const output = resolve(values.output);
    const reportOutput = resolve(values.report);
    if (output === reportOutput || (values.input && [output, reportOutput].includes(resolve(values.input)))) {
        throw new Error('Use different files for the input, rule pack and report');
    }
    const bytes = values.input ? await readFile(values.input) : await downloadSource();
    const config = JSON.parse(bytes);
    if (!Array.isArray(config?.rules) || !config.rules.length) throw new Error('Expected a config with a nonempty rules array');
    const chrome = values.chrome ?? process.env.CHROME_BIN ??
        (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');

    const seen = new Map();
    const entries = config.rules.map((rule, index) => {
        if (!rule || typeof rule.id !== 'string' || !rule.id.trim()) throw new Error(`Missing rule ID at rules[${index}]`);
        const occurrence = (seen.get(rule.id) ?? 0) + 1;
        seen.set(rule.id, occurrence);
        const notes = [];
        const entry = {sourceId: rule.id, occurrence, notes, ignoredFields: ignoredFields(rule)};
        if (rule.pageType || rule.isPdf || rule.isEbook) return {...entry, reason: 'non-webpage-rule'};
        const matches = matchGroups(rule, notes);
        if (!matches.length) return {...entry, reason: 'no-convertible-url-match'};
        const groups = Object.fromEntries(Object.entries(selectorFields).map(([group, fields]) =>
            [group, siteSelectors(config.generalRule ?? {}, rule, fields, notes)]));
        if (!Object.values(groups).some(selectors => selectors.length)) {
            return {...entry, reason: 'no-convertible-site-selectors'};
        }
        return {...entry, matches, groups};
    });
    const candidates = entries.filter(entry => entry.groups);
    const selectors = unique(candidates.flatMap(entry => Object.values(entry.groups).flat()));
    const invalid = await supportedSelectors(selectors, chrome);
    const pack = {version: 1, rules: []};

    const report = entries.map(({matches, groups, ...entry}) => {
        if (!groups) return entry;
        const recipe = makeRecipe(groups, invalid, entry.notes);
        if (Object.keys(recipe).length === 1) return {...entry, reason: 'no-valid-site-selectors'};
        const slug = entry.sourceId.replace(/[^a-zA-Z0-9._:-]/gu, '-').slice(0, 50);
        const name = entry.sourceId.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 160);
        const converted = matches.map(match => {
            const key = JSON.stringify([entry.sourceId, entry.occurrence, match.hosts[0]]);
            return {id: `immersive-${slug}-${hash(key).slice(0, 16)}`, name, match, ...recipe};
        });
        pack.rules.push(...converted);
        return {...entry, rules: converted.map(rule => ({id: rule.id, match: rule.match}))};
    });
    if (!pack.rules.length) throw new Error('No convertible site rules were found');
    if (pack.rules.length > limit.rules || Buffer.byteLength(JSON.stringify(pack, null, 2) + '\n') > limit.bytes) {
        throw new Error('Generated rule pack exceeds FluentRead’s import limits');
    }
    const convertedSourceRules = report.filter(entry => entry.rules).length;
    const summary = {
        source: values.input ?? sourceUrl, sourceSha256: hash(bytes), sourceRules: entries.length,
        convertedSourceRules, skippedSourceRules: entries.length - convertedSourceRules,
        outputRules: pack.rules.length, distinctHostPatterns: new Set(pack.rules.flatMap(rule => rule.match.hosts)).size,
        checkedCssSelectors: selectors.length, invalidCssSelectors: [...invalid],
    };
    await writeJson(reportOutput, {summary, rules: report});
    await writeJson(output, pack);
    console.log(JSON.stringify(summary, null, 2));
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
