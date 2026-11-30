// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { NanoHostRuntimeTargetStatusResponseSchema } from '../packages/app-api-schemas/dist/index.js';
import { entityIdPattern } from '../packages/protocol/dist/index.js';

// The public pattern is consumed outside JavaScript. Raw PCRE2 must not treat a final LF as EOF.
const pcre2Probe = `
import ctypes as c, ctypes.util, json, sys
request = json.load(sys.stdin)
lib = c.CDLL(ctypes.util.find_library('pcre2-8'))
lib.pcre2_compile_8.argtypes = [c.c_char_p, c.c_size_t, c.c_uint32, c.POINTER(c.c_int), c.POINTER(c.c_size_t), c.c_void_p]
lib.pcre2_compile_8.restype = c.c_void_p
lib.pcre2_match_data_create_from_pattern_8.argtypes = [c.c_void_p, c.c_void_p]
lib.pcre2_match_data_create_from_pattern_8.restype = c.c_void_p
lib.pcre2_match_8.argtypes = [c.c_void_p, c.c_char_p, c.c_size_t, c.c_size_t, c.c_uint32, c.c_void_p, c.c_void_p]
lib.pcre2_match_data_free_8.argtypes = [c.c_void_p]
lib.pcre2_code_free_8.argtypes = [c.c_void_p]
pattern = request['pattern'].encode()
error, offset = c.c_int(), c.c_size_t()
code = lib.pcre2_compile_8(pattern, len(pattern), 0, c.byref(error), c.byref(offset), None)
assert code, 'Public pattern must compile in PCRE2'
data = lib.pcre2_match_data_create_from_pattern_8(code, None)
assert data, 'PCRE2 match allocation failed'
try:
    results = []
    for value in request['values']:
        subject = value.encode()
        result = lib.pcre2_match_8(code, subject, len(subject), 0, 0, data, None)
        assert result >= 0 or result == -1, 'PCRE2 match failed'
        results.append(result >= 0)
    print(json.dumps(results))
finally:
    lib.pcre2_match_data_free_8(data)
    lib.pcre2_code_free_8(code)
`;

if (process.platform === 'linux') {
  test('public NanoHost epoch pattern and owner refuse every trailing character in JavaScript and PCRE2', () => {
    const epoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
    const values = [
      epoch,
      `${epoch}\n`,
      `${epoch}\r\n`,
      `${epoch}\r`,
      `${epoch}\u2028`,
      `${epoch}\u2029`,
      `${epoch}a`,
    ];
    const expected = [true, false, false, false, false, false, false];
    const document = JSON.parse(
      readFileSync(
        new URL('../apps/nanocore/openapi/app-api.openapi.json', import.meta.url),
        'utf8'
      )
    );
    const pattern = document.components.schemas[
      'nanohost.runtime-target.output'
    ].properties.physicalEpoch.anyOf.find((entry) => entry.type === 'string').pattern;
    assert.deepEqual(
      values.map((value) => entityIdPattern('hepoch').test(value)),
      expected
    );
    assert.deepEqual(
      values.map(
        (value) =>
          NanoHostRuntimeTargetStatusResponseSchema.shape.physicalEpoch.safeParse(value).success
      ),
      expected
    );
    const observed = spawnSync('python3', ['-c', pcre2Probe], {
      input: JSON.stringify({ pattern, values }),
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(observed.status, 0, 'The independent raw PCRE2 probe must execute successfully.');
    assert.deepEqual(JSON.parse(observed.stdout), expected);
  });
}
