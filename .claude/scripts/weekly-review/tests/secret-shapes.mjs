// Every value below is made up. Each row is a shape a credential can take in
// session text: a name, the text, and the fragment that must not survive masking.
// Used by the masking tests and by the scan of the finished report.
//
// No whole provider-shaped value sits in this file: the prefix is written out and
// the rest is joined on at run time (`${...}`), because a scanner that reads the
// source (GitHub push protection does) must not find a token, a key id, a webhook
// URL, a DSN or a private-key header here.

/** A made-up AWS access key id: AKIA and 16 more characters. Shared by the tests that cut or plant one. */
export const AWS_KEY_ID = `AKIA${'FAKEFAKEFAKE1234'}`;

/** A made-up Vercel personal token: the prefix, then characters that are not a real token. */
const VERCEL_TOKEN = `${'vcp'}_FAKE0123456789`;

const PEM_RSA_BEGIN = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
const PEM_RSA_END = ['-----END RSA', 'PRIVATE KEY-----'].join(' ');
const PEM_BEGIN = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');

export const SHAPES = [
  // prefixed tokens and URLs
  [
    'anthropic key',
    `key sk-ant-api03-${'AbCdEfGhIjKlMnOpQrStUv'} end`,
    'AbCdEfGh',
  ],
  [
    'github token',
    `token ghp_${'abcdefghijklmnopqrstuvwxyz0123456789'} end`,
    'abcdefghijklmnop',
  ],
  ['slack token', `xoxb-${'1234567890-FAKEFAKEFAKE'}`, '1234567890-FAKE'],
  ['aws access key id', `id ${AWS_KEY_ID} end`, AWS_KEY_ID],
  [
    'jwt',
    `${'eyJhbGciOiJIUzI1NiJ9'}.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc`,
    'eyJhbGciOiJIUzI1NiJ9',
  ],
  ['postgres url', 'DATABASE_URL=postgres://user:hunter2@host/db', 'hunter2'],
  ['url with credentials', 'https://user:pa55word@example.com/x', 'pa55word'],
  [
    'sentry dsn with a key that is not hex',
    `dsn https://FAKEDSNKEYzz0123456789@o1.ingest.${'sentry'}.io/1 end`,
    'FAKEDSNKEYzz0123456789',
  ],
  [
    'bare sentry dsn',
    `dsn https://0123456789abcdef0123456789abcdef@o123456.ingest.${'sentry'}.io/4501234567 end`,
    '0123456789abcdef0123456789abcdef',
  ],
  [
    'slack webhook',
    `curl https://hooks.slack.com/services/${'T0FAKE000/B0FAKE000/FAKEFAKEFAKEFAKEFAKE0000'}`,
    'FAKEFAKEFAKEFAKEFAKE0000',
  ],
  [
    'discord webhook',
    `https://discord.com/api/${'webhooks'}/123456789012345678/FAKE-token_value.abc`,
    'FAKE-token_value',
  ],
  // JSON values under secret-looking keys
  ['json password', '{"password":"hunter2hunter2"}', 'hunter2hunter2'],
  [
    'json token with spaces',
    '{ "token" : "abc123def456ghi" }',
    'abc123def456ghi',
  ],
  ['json apiKey', '{"apiKey":"k_1234567890abcdef"}', 'k_1234567890abcdef'],
  [
    'json clientSecret',
    '{"clientSecret":"cs_FAKEFAKEFAKE"}',
    'cs_FAKEFAKEFAKE',
  ],
  ['json numeric secret', '{"token": 987654321}', '987654321'],
  [
    'json nested key',
    '{"auth":{"session_id":"FAKESESSION123"}}',
    'FAKESESSION123',
  ],
  // headers
  [
    'bearer',
    'Authorization: Bearer abcdef0123456789abcdef',
    'abcdef0123456789abcdef',
  ],
  [
    'bearer outside a header',
    'it sent Bearer abcdef0123456789abcdef today',
    'abcdef0123456789abcdef',
  ],
  [
    'basic authorization',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    'dXNlcjpwYXNzd29yZA',
  ],
  ['token scheme', 'Authorization: Token FAKE1234567890', 'FAKE1234567890'],
  [
    'unusual scheme',
    'Authorization: AWS4-HMAC-SHA256 Credential=FAKE/20261105/us-east-1/s3',
    'AWS4-HMAC',
  ],
  [
    'quoted header',
    `curl -H 'Authorization: Digest FAKEDIGEST123' https://x`,
    'FAKEDIGEST123',
  ],
  ['x-api-key', 'x-api-key: FAKEKEY123456', 'FAKEKEY123456'],
  [
    'x-api-key in curl',
    `curl -H "X-API-Key: FAKE987654321" https://x`,
    'FAKE987654321',
  ],
  ['cookie', 'Cookie: sid=FAKESESSIONVALUE; theme=dark', 'FAKESESSIONVALUE'],
  // objects and arrays under secret-named keys: every scalar goes, inner keys stay
  [
    'json object under token',
    '{"token": {"value": "FAKEOBJVALUE123", "n": 1}}',
    'FAKEOBJVALUE123',
  ],
  ['json object number', '{"token": {"id": 8675309123}}', '8675309123'],
  [
    'json credentials object',
    '{"credentials": {"pass": "FAKEPASS123", "user": "u"}}',
    'FAKEPASS123',
  ],
  [
    'json secrets array',
    '{"secrets": ["FAKESECRETONE1", "FAKESECRETTWO2"]}',
    'FAKESECRETTWO2',
  ],
  [
    'json apiKeys array of objects',
    '{"apiKeys": [{"id": "FAKEKEYID99"}]}',
    'FAKEKEYID99',
  ],
  [
    'json nested twice',
    '{"auth": {"deep": {"deeper": ["FAKENEST1234"]}}}',
    'FAKENEST1234',
  ],
  [
    'json value on the next line',
    '{"password":\n  {"v": "FAKENEWLINE12"}}',
    'FAKENEWLINE12',
  ],
  [
    'python repr, single quotes',
    "{'password': 'FAKEPYPASS123', 'other': 1}",
    'FAKEPYPASS123',
  ],
  [
    'python repr, nested',
    "{'token': {'value': 'FAKEPYNEST123'}}",
    'FAKEPYNEST123',
  ],
  [
    'python repr, bare words',
    "{'secret': {'v': FAKEBARE123, 'w': None}}",
    'FAKEBARE123',
  ],
  [
    'bracket inside a string does not end the span (before)',
    '{"token": {"v": "a}b]c FAKEBRACKET123", "w": 1}}',
    'FAKEBRACKET123',
  ],
  [
    'bracket inside a string does not end the span (after)',
    '{"token": {"v": "a}b]c", "w": "FAKEAFTER456"}}',
    'FAKEAFTER456',
  ],
  [
    'escaped quote inside a string',
    '{"token": {"v": "a\\"b FAKEESCAPED12", "w": "x"}}',
    'FAKEESCAPED12',
  ],
  [
    'truncated object, first value',
    '{"token": {"value": "FAKETRUNC123", "more": "FAKETRUNC4',
    'FAKETRUNC123',
  ],
  [
    'truncated object, cut inside a string',
    '{"token": {"value": "x", "more": "FAKETRUNC456',
    'FAKETRUNC456',
  ],
  [
    'truncated array',
    '{"secrets": ["FAKETRUNCARR123", 7, "FAKE',
    'FAKETRUNCARR123',
  ],
  [
    'truncated before any value',
    'raw: {"apiKey": {"v": "FAKEMIDSTRING12',
    'FAKEMIDSTRING12',
  ],
  // JSON inside a shell string: the quotes arrive escaped, curl -d "{\"api_key\": \"X\"}"
  [
    'shell-escaped json, scalar',
    'curl -d "{\\"api_key\\": \\"FAKEESCKEY123\\"}" https://x',
    'FAKEESCKEY123',
  ],
  [
    'shell-escaped json, beside other keys',
    'curl -d "{\\"user\\": \\"alice\\", \\"password\\": \\"FAKEESCPW5678\\"}" https://x',
    'FAKEESCPW5678',
  ],
  [
    'shell-escaped json, under an outer key',
    'curl -d "{\\"outer\\": {\\"password\\": \\"FAKEESCOUT123\\"}}"',
    'FAKEESCOUT123',
  ],
  [
    'shell-escaped json, object',
    'curl -d "{\\"token\\": {\\"value\\": \\"FAKEESCNEST12\\", \\"n\\": 5}}"',
    'FAKEESCNEST12',
  ],
  [
    'shell-escaped json, object number',
    'curl -d "{\\"token\\": {\\"id\\": 8675309456}}"',
    '8675309456',
  ],
  [
    'shell-escaped json, array',
    'curl -d "{\\"secrets\\": [\\"FAKEESCARR123\\", \\"FAKEESCARR456\\"]}"',
    'FAKEESCARR456',
  ],
  [
    'shell-escaped json, array of objects',
    'curl -d "{\\"apiKeys\\": [{\\"id\\": \\"FAKEESCOBJ99\\"}]}"',
    'FAKEESCOBJ99',
  ],
  [
    'shell-escaped json, single quotes',
    "echo \"{\\'password\\': \\'FAKEESCSQ123456\\'}\"",
    'FAKEESCSQ123456',
  ],
  [
    'shell-escaped json, bracket in a string (before)',
    'curl -d "{\\"token\\": {\\"v\\": \\"a}b FAKEESCBR12\\", \\"w\\": 1}}"',
    'FAKEESCBR12',
  ],
  [
    'shell-escaped json, bracket in a string (after)',
    'curl -d "{\\"token\\": {\\"v\\": \\"a}b\\", \\"w\\": \\"FAKEESCAFT34\\"}}"',
    'FAKEESCAFT34',
  ],
  [
    'shell-escaped json, value with spaces',
    'curl -d "{\\"password\\": \\"FAKE esc pw 123\\"}"',
    'esc pw 123',
  ],
  [
    'shell-escaped json, a plain quote inside the value',
    'curl -d "{\\"token\\": \\"ab"cd FAKEQ3SECRET1\\"}"',
    'FAKEQ3SECRET1',
  ],
  [
    'shell-escaped json, truncated',
    'curl -d "{\\"token\\": {\\"value\\": \\"FAKEESCTRUNC12',
    'FAKEESCTRUNC12',
  ],
  [
    'shell-escaped json, truncated array',
    'curl -d "{\\"secrets\\": [\\"FAKEESCTA123\\", \\"FAKEESCTA456',
    'FAKEESCTA456',
  ],
  [
    'google api key',
    `key AIza${'SyFAKE0123456789abcdefghijklmnopqrs'} end`,
    'SyFAKE0123456789',
  ],
  // flags
  ['--token', `vercel --token ${VERCEL_TOKEN} deploy`, VERCEL_TOKEN],
  ['--token=', `vercel --token=${VERCEL_TOKEN} deploy`, VERCEL_TOKEN],
  ['--password quoted', `tool --password 'FAKE pass word' run`, 'FAKE pass'],
  ['--password=', 'tool --password=hunter2 run', 'hunter2'],
  ['--api-key', 'tool --api-key FAKEAPIKEY12345', 'FAKEAPIKEY12345'],
  ['mysql -p', 'mysql -u root -pFakePw mydb', 'FakePw'],
  ['attached -p with digits', 'client -pFakePw123 host', 'FakePw123'],
  ['curl -u', 'curl -u admin:FakePass123 https://x', 'FakePass123'],
  ['--user', 'curl --user admin:FakePass123 https://x', 'FakePass123'],
  // piped into a --stdin tool
  [
    'echo into stdin',
    'echo "FAKE-secret-value" | railway variables set X --stdin',
    'FAKE-secret-value',
  ],
  [
    'echo -n into stdin',
    'echo -n FAKEVALUE123 | vercel env add TOKEN production --stdin',
    'FAKEVALUE123',
  ],
  [
    'printf into stdin',
    `printf '%s' FAKEVALUE456 | tool --stdin`,
    'FAKEVALUE456',
  ],
  [
    'echo into gh secret set',
    'echo FAKEGHSECRET1 | gh secret set MYNAME',
    'FAKEGHSECRET1',
  ],
  [
    'echo into gh secret set with a repo flag',
    'echo "FAKEGHSECRET2" | gh secret set MYNAME --repo o/r',
    'FAKEGHSECRET2',
  ],
  [
    'echo into vercel env add',
    'echo "FAKEVERCELVAL2" | vercel env add FOO production',
    'FAKEVERCELVAL2',
  ],
  [
    'printf into railway variables set',
    `printf '%s' FAKERAILVAL3 | railway variables set FOO`,
    'FAKERAILVAL3',
  ],
  [
    'echo into npx wrangler secret put',
    'echo FAKEWRANGLER4 | npx wrangler secret put FOO',
    'FAKEWRANGLER4',
  ],
  ['sshpass -p', 'sshpass -p FAKESSHPW123 ssh host', 'FAKESSHPW123'],
  ['sshpass -p quoted', `sshpass -p 'FAKE ssh pw' ssh host`, 'FAKE ssh'],
  [
    'sshpass with other flags first',
    'sshpass -v -p FAKESSHPW456 scp a b:c',
    'FAKESSHPW456',
  ],
  // names
  ['export', 'export UW_API_KEY="abc123def456"', 'abc123def456'],
  [
    'NAME=value',
    'SENTRY_AUTH_TOKEN=FAKEVALUE789 npm run build',
    'FAKEVALUE789',
  ],
  ['NAME: value', 'API_KEY: FAKEvalue123', 'FAKEvalue123'],
  ['lower-case name: value', 'client_secret: FAKEvalue456', 'FAKEvalue456'],
  ['password: value', 'DATABASE_PASSWORD: hunter2', 'hunter2'],
  ['dsn: value', 'SENTRY_DSN: FAKEDSNVALUE', 'FAKEDSNVALUE'],
  // opaque strings with no name next to them
  [
    '32-hex key',
    'the key was 0123456789abcdef0123456789abcdef today',
    '0123456789abcdef0123456789abcdef',
  ],
  [
    '40-hex',
    'hash 0123456789abcdef0123456789abcdef01234567',
    '0123456789abcdef0123456789abcdef01234567',
  ],
  [
    'bare aws secret',
    `secret ${'wJalrXUtnFEMI'}/K7MDENG/bPxRfiCYEXAMPLEKEY end`,
    'wJalrXUtnFEMI',
  ],
  [
    'padded base64',
    'blob QWxhZGRpbjpvcGVuIHNlc2FtZVRoaXNJc0Zha2VEYXRhMTIzNDU2Nw== end',
    'QWxhZGRpbjpv',
  ],
  [
    'padded base64 with + and /',
    'blob ab+cd/ef+gh/ij+kl/mn+op/qr+st/uv+wx/yz0123456== end',
    'ab+cd/ef+gh',
  ],
  [
    'long unbroken token',
    'tok FAKETOKENFAKETOKENFAKETOKENFAKETOKENFAKETOKEN end',
    'FAKETOKENFAKETOKENFAKETOKEN',
  ],
  // PEM
  [
    'pem block',
    `${PEM_RSA_BEGIN}\nMIIEFAKEFAKEFAKEFAKEFAKE\nZmFrZWZha2VmYWtlZmFrZQ==\n${PEM_RSA_END}`,
    'MIIEFAKEFAKEFAKE',
  ],
  [
    'pem cut off',
    `out:\n${PEM_BEGIN}\nMIIEFAKEFAKEFAKEFAKEFAKE\nZmFrZWZha2VmYWtlZmFrZQ==`,
    'MIIEFAKEFAKEFAKE',
  ],
  [
    'pem body only',
    `${'MIIEFAKEFAKEFAKE'.repeat(4)}\n${'ZmFrZWZha2VmYWtl'.repeat(4)}\ntail`,
    'MIIEFAKEFAKEFAKE',
  ],
  [
    'pem body only, with + and /',
    `${'MIIE+FAKE/FAKE+FAKE/'.repeat(3)}\n${'Zm+rZWZh/2Vm+Wtl/Zm+r'.repeat(3)}\ntail`,
    'MIIE+FAKE/FAKE+',
  ],
];
