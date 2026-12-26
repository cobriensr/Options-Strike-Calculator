// @vitest-environment node

/**
 * Two drift guards for the Take-It classifier JSON, read as text from files in
 * three languages that nothing imports from one another.
 *
 * Schema parity. Three files decide which `xgb_json_schema` values a reader
 * accepts: the writer (`SUPPORTED_XGB_JSON_SCHEMA` in
 * ml/src/takeit/export_model.py), Vercel's scorer (`SUPPORTED_XGB_JSON_SCHEMAS`
 * in api/_lib/takeit-score.ts) and the sidecar (`SUPPORTED_XGB_JSON_SCHEMAS` in
 * sidecar/src/takeit_bundles.py). A reader that accepts a file the others
 * refuse would explain, or score, a model its siblings cannot use.
 *
 * Version rule. ml/requirements.txt pins the XGBoost that writes the classifier
 * JSON. XGBoost reads a file written by an older release and promises nothing
 * for one written by a newer release, so the sidecar may run a newer XGBoost
 * than the trainer, never an older one. A fixture model written by the
 * trainer's XGBoost must also be in sidecar/tests/fixtures/takeit, where the
 * sidecar's test_takeit_real_model.py loads it with the installed one. The CI
 * parity model (ml/tests/fixtures/takeit_ci_model.json, which
 * takeit-score.parity.test.ts scores on every run) must be written by that
 * release too, so a pin bump regenerates it in the same commit.
 *
 * These ran as sidecar pytest files, which the local gate never runs. Here the
 * gate runs them whenever one of the files below changes (the `guarded` area
 * in scripts/_lib/gate-plan.mjs). Spec:
 * docs/superpowers/specs/2026-12-22-takeit-guards-in-local-gate.md.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const TS_FILE = 'api/_lib/takeit-score.ts';
const ML_FILE = 'ml/src/takeit/export_model.py';
const SIDECAR_FILE = 'sidecar/src/takeit_bundles.py';
const ML_REQUIREMENTS = 'ml/requirements.txt';
const SIDECAR_REQUIREMENTS = 'sidecar/requirements.txt';
const FIXTURE_DIR = 'sidecar/tests/fixtures/takeit';
const CI_MODEL = 'ml/tests/fixtures/takeit_ci_model.json';

/*
 * The checks are plain functions of each file's text (and the fixture folder's
 * file names), so the self-tests below call them on made-up input. They throw
 * with the message a failing guard shows.
 *
 * Every pattern is anchored at a line start (`m` flag), so a comment that
 * mentions a name cannot be parsed in place of the assignment.
 */

/** `[export] const SUPPORTED_XGB_JSON_SCHEMAS[: type] = new Set([...])`. */
const TS_SET =
  /^(?:export\s+)?const\s+SUPPORTED_XGB_JSON_SCHEMAS\b[^=]*=\s*new Set\(\[([^\]]*)\]\)/m;
/** `SUPPORTED_XGB_JSON_SCHEMAS[: type] = frozenset({...})`; the `\s*` admits the
 * multi-line shape `ruff format` writes for a set with a trailing comma. */
const SIDECAR_SET =
  /^SUPPORTED_XGB_JSON_SCHEMAS\b[^=]*=\s*frozenset\(\s*\{([^}]*)\}\s*\)/m;
/** `SUPPORTED_XGB_JSON_SCHEMA = "..."`. */
const ML_VALUE = /^SUPPORTED_XGB_JSON_SCHEMA\s*=\s*"([^"]+)"/m;
/** One quoted string, single or double quotes. */
const QUOTED = /['"]([^'"]*)['"]/g;
/** `xgboost==<version>` at a line start. */
const XGBOOST_PIN = /^xgboost==(\S+)/m;
/** A plain release: digits and dots. A pre-release would be misordered. */
const RELEASE_FORM = /^\d+(\.\d+)*$/;

/** The values quoted in a set literal's body, a trailing comma or line break
 * inside included. A set with none is a parse failure, so two empty sets never
 * count as agreeing. */
function quotedValues(body: string, file: string): Set<string> {
  const values = new Set([...body.matchAll(QUOTED)].map(([, v]) => v ?? ''));
  if (values.size === 0) {
    throw new Error(`${file}: the supported schema set has no quoted value`);
  }
  return values;
}

/** The set `takeit-score.ts` assigns to SUPPORTED_XGB_JSON_SCHEMAS. */
function tsSchemas(source: string): Set<string> {
  const match = TS_SET.exec(source);
  if (match?.[1] == null) {
    throw new Error(
      `${TS_FILE}: no \`SUPPORTED_XGB_JSON_SCHEMAS = new Set([...])\` found`,
    );
  }
  return quotedValues(match[1], TS_FILE);
}

/** The set `takeit_bundles.py` assigns to SUPPORTED_XGB_JSON_SCHEMAS. */
function sidecarSchemas(source: string): Set<string> {
  const match = SIDECAR_SET.exec(source);
  if (match?.[1] == null) {
    throw new Error(
      `${SIDECAR_FILE}: no \`SUPPORTED_XGB_JSON_SCHEMAS = frozenset({...})\` found`,
    );
  }
  return quotedValues(match[1], SIDECAR_FILE);
}

/** The string `export_model.py` assigns to SUPPORTED_XGB_JSON_SCHEMA. */
function mlSchema(source: string): string {
  const match = ML_VALUE.exec(source);
  if (match?.[1] == null) {
    throw new Error(
      `${ML_FILE}: no \`SUPPORTED_XGB_JSON_SCHEMA = "..."\` found`,
    );
  }
  return match[1];
}

/** A set as it reads in a failure message: sorted, JSON. */
function listed(values: ReadonlySet<string>): string {
  return JSON.stringify([...values].sort());
}

/** Vercel's scorer and the sidecar accept the same schemas. */
function checkSchemasAgree(tsSource: string, sidecarSource: string): void {
  const ts = tsSchemas(tsSource);
  const sidecar = sidecarSchemas(sidecarSource);
  if (
    ts.size !== sidecar.size ||
    [...ts].some((value) => !sidecar.has(value))
  ) {
    throw new Error(
      `${TS_FILE} accepts ${listed(ts)} but ${SIDECAR_FILE} accepts ${listed(sidecar)}: edit both together`,
    );
  }
}

/** The schema the writer stamps is one the sidecar accepts. */
function checkWriterSchema(mlSource: string, sidecarSource: string): void {
  const stamped = mlSchema(mlSource);
  const sidecar = sidecarSchemas(sidecarSource);
  if (!sidecar.has(stamped)) {
    throw new Error(
      `${ML_FILE} stamps "${stamped}", which ${SIDECAR_FILE} does not accept (it accepts ${listed(sidecar)}): edit both together`,
    );
  }
}

/** The version a requirements file pins as `xgboost==<version>`. */
function xgboostPin(requirementsText: string, file: string): string {
  const match = XGBOOST_PIN.exec(requirementsText);
  if (match?.[1] == null) {
    throw new Error(`${file}: no \`xgboost==<version>\` line found`);
  }
  return match[1];
}

/** A plain release's numbers, so 3.10.0 orders above 3.9.9. */
function releaseParts(version: string, file: string): number[] {
  if (!RELEASE_FORM.test(version)) {
    throw new Error(
      `${file}: xgboost==${version} is not a plain release (digits and dots), so this check cannot order it`,
    );
  }
  return version.split('.').map((part) => Number.parseInt(part, 10));
}

/** Positive when `a` is the newer release. The shorter one is padded with
 * zeros, so 3.4 equals 3.4.0, as PEP 440 has it. */
function compareReleases(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The trainer's pin is not newer than the sidecar's locked xgboost, which is
 * the one the Dockerfile installs and CI installs through requirements-dev. */
function checkSidecarNotOlder(
  mlRequirements: string,
  sidecarRequirements: string,
): void {
  const pin = xgboostPin(mlRequirements, ML_REQUIREMENTS);
  const locked = xgboostPin(sidecarRequirements, SIDECAR_REQUIREMENTS);
  const newer = compareReleases(
    releaseParts(pin, ML_REQUIREMENTS),
    releaseParts(locked, SIDECAR_REQUIREMENTS),
  );
  if (newer > 0) {
    throw new Error(
      `${ML_REQUIREMENTS} pins xgboost==${pin}, newer than the sidecar's ${locked} (${SIDECAR_REQUIREMENTS}): raise the sidecar first`,
    );
  }
}

/** A fixture model written by the trainer's xgboost is in the fixture folder. */
function checkFixtureExists(
  mlRequirements: string,
  fixtureNames: readonly string[],
): void {
  const pin = xgboostPin(mlRequirements, ML_REQUIREMENTS);
  const wanted = `xgb-${pin}_classifier.json`;
  if (!fixtureNames.includes(wanted)) {
    throw new Error(
      `no ${FIXTURE_DIR}/${wanted}: write one with ${FIXTURE_DIR}/generate_fixture.py before ml/ pins xgboost==${pin}`,
    );
  }
}

/** The release in the classifier JSON's `xgb_model.version`, a list of integers
 * such as `[3, 4, 1]`, as a dotted string. */
function modelRelease(modelText: string): string {
  let version: unknown;
  try {
    version = (JSON.parse(modelText) as { xgb_model?: { version?: unknown } })
      .xgb_model?.version;
  } catch {
    throw new Error(`${CI_MODEL}: not JSON`);
  }
  if (
    !Array.isArray(version) ||
    version.length === 0 ||
    !version.every((part) => Number.isInteger(part))
  ) {
    throw new Error(
      `${CI_MODEL}: no \`xgb_model.version\` list of integers found`,
    );
  }
  return version.join('.');
}

/** The CI parity model was written by the release `ml/requirements.txt` pins.
 * Without this, a pin bump leaves the model on the old release and nothing
 * notices: the layout test compares key names, and a release can change a
 * value's format without adding a key. */
function checkCiModelRelease(modelText: string, mlRequirements: string): void {
  const pin = xgboostPin(mlRequirements, ML_REQUIREMENTS);
  const written = modelRelease(modelText);
  if (
    compareReleases(
      releaseParts(written, CI_MODEL),
      releaseParts(pin, ML_REQUIREMENTS),
    ) !== 0
  ) {
    throw new Error(
      `${CI_MODEL} was written by xgboost ${written}, but ${ML_REQUIREMENTS} pins xgboost==${pin}: rerun ml.src.takeit.generate_ci_parity_model in the same commit as the pin`,
    );
  }
}

/** A repo file's text. Vitest runs from the repo root. */
function readRepoFile(relative: string): string {
  return readFileSync(resolve(process.cwd(), relative), 'utf8');
}

describe('takeit model guard: supported classifier JSON schemas', () => {
  it("accepts the schemas the sidecar accepts in Vercel's scorer", () => {
    expect(() =>
      checkSchemasAgree(readRepoFile(TS_FILE), readRepoFile(SIDECAR_FILE)),
    ).not.toThrow();
  });

  it('accepts the schema the writer stamps in the sidecar', () => {
    expect(() =>
      checkWriterSchema(readRepoFile(ML_FILE), readRepoFile(SIDECAR_FILE)),
    ).not.toThrow();
  });
});

describe('takeit model guard: the xgboost version rule', () => {
  it("runs a sidecar xgboost at least as new as the trainer's", () => {
    expect(() =>
      checkSidecarNotOlder(
        readRepoFile(ML_REQUIREMENTS),
        readRepoFile(SIDECAR_REQUIREMENTS),
      ),
    ).not.toThrow();
  });

  it("has a fixture written by the trainer's xgboost", () => {
    expect(() =>
      checkFixtureExists(
        readRepoFile(ML_REQUIREMENTS),
        readdirSync(resolve(process.cwd(), FIXTURE_DIR)),
      ),
    ).not.toThrow();
  });

  it("holds a CI parity model written by the trainer's xgboost", () => {
    expect(() =>
      checkCiModelRelease(
        readRepoFile(CI_MODEL),
        readRepoFile(ML_REQUIREMENTS),
      ),
    ).not.toThrow();
  });
});

const SIDECAR_21 =
  'SUPPORTED_XGB_JSON_SCHEMAS: frozenset[str] = frozenset({"2.1"})\n';
const TS_21 =
  "const SUPPORTED_XGB_JSON_SCHEMAS: ReadonlySet<string> = new Set(['2.1']);\n";

/** A requirements file's text with an xgboost pin among other lines. */
function requirements(version: string): string {
  return `numpy==2.5.5\nxgboost==${version}\nzstandard==0.25.0\n`;
}

describe('self-test: the parsers', () => {
  it.each([
    ['the TS set', (s: string) => tsSchemas(s), TS_FILE],
    ['the sidecar set', (s: string) => sidecarSchemas(s), SIDECAR_FILE],
    ['the writer value', (s: string) => mlSchema(s), ML_FILE],
  ])(
    '%s fails naming its file when the text has no match',
    (_what, parse, file) => {
      expect(() =>
        parse("export const SCHEMAS = ['2.1'];\nSCHEMA = '2.1'\n"),
      ).toThrow(new RegExp(`${file.replaceAll('.', '\\.')}: no `));
    },
  );

  it.each([
    [
      'the ml requirements',
      ML_REQUIREMENTS,
      (v: string) => checkSidecarNotOlder(v, requirements('3.4.1')),
    ],
    [
      'the sidecar lock',
      SIDECAR_REQUIREMENTS,
      (v: string) => checkSidecarNotOlder(requirements('3.4.1'), v),
    ],
    [
      'the fixture check',
      ML_REQUIREMENTS,
      (v: string) => checkFixtureExists(v, []),
    ],
    [
      'the CI model check',
      ML_REQUIREMENTS,
      (v: string) => checkCiModelRelease(ciModel([3, 4, 1]), v),
    ],
  ])(
    '%s fails naming its file when no xgboost pin is there',
    (_what, file, run) => {
      expect(() =>
        run('numpy==2.5.5\n# xgboost==3.4.1\nxgboost>=2.1\n'),
      ).toThrow(new RegExp(`${file.replaceAll('.', '\\.')}: no \`xgboost==`));
    },
  );

  it('reads a one-line set, in either quote style, in each language', () => {
    expect(
      tsSchemas(
        'const SUPPORTED_XGB_JSON_SCHEMAS = new Set(["2.1", \'2.2\']);',
      ),
    ).toEqual(new Set(['2.1', '2.2']));
    expect(
      sidecarSchemas(
        'SUPPORTED_XGB_JSON_SCHEMAS = frozenset({"2.1", \'2.2\'})',
      ),
    ).toEqual(new Set(['2.1', '2.2']));
    expect(mlSchema('SUPPORTED_XGB_JSON_SCHEMA = "2.2"\n')).toBe('2.2');
  });

  it('reads the multi-line shape prettier and ruff format write', () => {
    expect(
      tsSchemas(
        [
          'export const SUPPORTED_XGB_JSON_SCHEMAS: ReadonlySet<string> = new Set([',
          "  '2.1',",
          "  '2.2',",
          ']);',
        ].join('\n'),
      ),
    ).toEqual(new Set(['2.1', '2.2']));
    expect(
      sidecarSchemas(
        [
          'SUPPORTED_XGB_JSON_SCHEMAS: frozenset[str] = frozenset(',
          '    {',
          '        "2.1",',
          '        "2.2",',
          '    }',
          ')',
        ].join('\n'),
      ),
    ).toEqual(new Set(['2.1', '2.2']));
  });

  it('does not parse a comment that mentions the name in place of the assignment', () => {
    const tsComments = [
      "// const SUPPORTED_XGB_JSON_SCHEMAS = new Set(['2.0']);",
      " * SUPPORTED_XGB_JSON_SCHEMAS = new Set(['2.0'])",
    ].join('\n');
    expect(tsSchemas(`${tsComments}\n${TS_21}`)).toEqual(new Set(['2.1']));
    expect(() => tsSchemas(tsComments)).toThrow(/takeit-score\.ts: no /);

    const pyComment = '# SUPPORTED_XGB_JSON_SCHEMAS = frozenset({"2.0"})\n';
    expect(sidecarSchemas(`${pyComment}${SIDECAR_21}`)).toEqual(
      new Set(['2.1']),
    );
    expect(() => sidecarSchemas(pyComment)).toThrow(/takeit_bundles\.py: no /);

    const mlComment = '# SUPPORTED_XGB_JSON_SCHEMA = "2.0"\n';
    expect(mlSchema(`${mlComment}SUPPORTED_XGB_JSON_SCHEMA = "2.1"\n`)).toBe(
      '2.1',
    );
    expect(() => mlSchema(mlComment)).toThrow(/export_model\.py: no /);
  });

  it('fails a set that holds no quoted value, so two empty sets never agree', () => {
    expect(() =>
      tsSchemas('const SUPPORTED_XGB_JSON_SCHEMAS = new Set([]);'),
    ).toThrow(/takeit-score\.ts: .*no quoted/);
    expect(() =>
      sidecarSchemas('SUPPORTED_XGB_JSON_SCHEMAS = frozenset({})'),
    ).toThrow(/takeit_bundles\.py: .*no quoted/);
  });
});

describe('self-test: the schema checks', () => {
  it('passes the same set in both files, whatever the order', () => {
    expect(() => checkSchemasAgree(TS_21, SIDECAR_21)).not.toThrow();
    expect(() =>
      checkSchemasAgree(
        "const SUPPORTED_XGB_JSON_SCHEMAS = new Set(['2.1', '2.2']);",
        'SUPPORTED_XGB_JSON_SCHEMAS = frozenset({"2.2", "2.1"})',
      ),
    ).not.toThrow();
  });

  it('fails a TS set that differs from the sidecar set, naming both sets', () => {
    expect(() =>
      checkSchemasAgree(
        "const SUPPORTED_XGB_JSON_SCHEMAS = new Set(['2.1', '2.2']);",
        SIDECAR_21,
      ),
    ).toThrow(
      /takeit-score\.ts accepts \["2\.1","2\.2"\].*takeit_bundles\.py accepts \["2\.1"\]/,
    );
    expect(() =>
      checkSchemasAgree(
        TS_21,
        'SUPPORTED_XGB_JSON_SCHEMAS = frozenset({"2.0"})',
      ),
    ).toThrow(
      /takeit-score\.ts accepts \["2\.1"\].*takeit_bundles\.py accepts \["2\.0"\]/,
    );
  });

  it('fails a TS set that is a strict subset of the sidecar set', () => {
    expect(() =>
      checkSchemasAgree(
        TS_21,
        'SUPPORTED_XGB_JSON_SCHEMAS = frozenset({"2.1", "2.2"})',
      ),
    ).toThrow(
      /takeit-score\.ts accepts \["2\.1"\].*takeit_bundles\.py accepts \["2\.1","2\.2"\]/,
    );
  });

  it('passes a writer schema the sidecar accepts and fails one it does not', () => {
    expect(() =>
      checkWriterSchema('SUPPORTED_XGB_JSON_SCHEMA = "2.1"\n', SIDECAR_21),
    ).not.toThrow();
    expect(() =>
      checkWriterSchema('SUPPORTED_XGB_JSON_SCHEMA = "2.2"\n', SIDECAR_21),
    ).toThrow(
      /export_model\.py stamps "2\.2".*takeit_bundles\.py does not accept \(it accepts \["2\.1"\]\)/,
    );
  });
});

/** A CI parity model's text: the classifier JSON, cut down to the field the
 * check reads. */
function ciModel(version: unknown): string {
  return JSON.stringify({ xgb_model: { version } });
}

describe('self-test: the CI model version', () => {
  it.each([
    ['3.4.1', [3, 4, 1]],
    ['3.4', [3, 4, 0]],
    ['3.4.0', [3, 4]],
    ['3.10.0', [3, 10, 0]],
  ])('passes pin %s against a model written by %j', (pin, written) => {
    expect(() =>
      checkCiModelRelease(ciModel(written), requirements(pin)),
    ).not.toThrow();
  });

  it.each([
    ['3.4.1', [3, 4, 0], '3.4.0'],
    ['3.4.1', [3, 5, 1], '3.5.1'],
    ['3.4.1', [2, 9, 9], '2.9.9'],
    ['3.10.0', [3, 9, 9], '3.9.9'],
  ])(
    'fails pin %s against a model written by %j, naming both releases and the fix',
    (pin, written, shown) => {
      expect(() =>
        checkCiModelRelease(ciModel(written), requirements(pin)),
      ).toThrow(
        new RegExp(
          `ml/tests/fixtures/takeit_ci_model\\.json was written by xgboost ${shown.replaceAll('.', '\\.')}, but ml/requirements\\.txt pins xgboost==${pin.replaceAll('.', '\\.')}: .*generate_ci_parity_model`,
        ),
      );
    },
  );

  it.each([
    ['no xgb_model', '{}'],
    ['no version', JSON.stringify({ xgb_model: {} })],
    ['an empty version', ciModel([])],
    ['a version that is not a list', ciModel('3.4.1')],
    ['a version of text', ciModel(['3', '4', '1'])],
    ['text that is not JSON', 'not json'],
  ])('fails naming the model file when it has %s', (_what, text) => {
    expect(() => checkCiModelRelease(text, requirements('3.4.1'))).toThrow(
      /ml\/tests\/fixtures\/takeit_ci_model\.json: /,
    );
  });
});

describe('self-test: the version rule', () => {
  it.each([
    ['3.4.1', '3.4.1'],
    ['3.4.0', '3.4.1'],
    ['3.9.9', '3.10.0'],
    ['3.4', '3.4.0'],
    ['3.4.0', '3.4'],
    ['2.9', '3.0.0'],
  ])('lets pin %s stand against a sidecar at %s', (pin, locked) => {
    expect(() =>
      checkSidecarNotOlder(requirements(pin), requirements(locked)),
    ).not.toThrow();
  });

  it.each([
    ['3.5.0', '3.4.1'],
    ['3.10.0', '3.9.9'],
    ['3.4.1', '3.4'],
    ['4', '3.9.9'],
  ])(
    'fails pin %s against a sidecar at %s: raise the sidecar first',
    (pin, locked) => {
      expect(() =>
        checkSidecarNotOlder(requirements(pin), requirements(locked)),
      ).toThrow(
        new RegExp(
          `ml/requirements\\.txt pins xgboost==${pin.replaceAll('.', '\\.')}, newer than the sidecar's ${locked.replaceAll('.', '\\.')}.*: raise the sidecar first`,
        ),
      );
    },
  );

  it.each([
    ['the pin', '3.5.0rc1', '3.5.0'],
    ['the lock', '3.4.1', '3.5.0.dev0'],
    ['the pin, a local version', '3.4.1+cpu', '3.4.1'],
  ])(
    'refuses a pre-release or local version in %s instead of misordering it',
    (_what, pin, locked) => {
      expect(() =>
        checkSidecarNotOlder(requirements(pin), requirements(locked)),
      ).toThrow(/requirements\.txt: xgboost==\S+ is not a plain release/);
    },
  );

  it("passes when the fixture folder holds the pin's classifier file", () => {
    expect(() =>
      checkFixtureExists(requirements('3.4.1'), [
        'xgb-3.4.1_classifier.json',
        'xgb-3.4.1_golden.json',
      ]),
    ).not.toThrow();
  });

  it.each([
    ['no files', []],
    [
      'only another release',
      ['xgb-3.2.0_classifier.json', 'xgb-3.2.0_golden.json'],
    ],
    ['only the golden file', ['xgb-3.5.0_golden.json', 'generate_fixture.py']],
  ])(
    'fails with the generate_fixture message for pin 3.5.0 when the folder has %s',
    (_what, names) => {
      expect(() => checkFixtureExists(requirements('3.5.0'), names)).toThrow(
        /no sidecar\/tests\/fixtures\/takeit\/xgb-3\.5\.0_classifier\.json: write one with sidecar\/tests\/fixtures\/takeit\/generate_fixture\.py before ml\/ pins xgboost==3\.5\.0/,
      );
    },
  );
});
