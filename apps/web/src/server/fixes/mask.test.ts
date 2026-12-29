import assert from "node:assert/strict";
import test from "node:test";
import { findSecrets, maskField, maskSecrets } from "./mask";

// Every token here is made from pieces, and at run time: this repository is public, and a
// scanner cannot tell a made-up token from a real one.
const MIXED = "q7Zt2Lx9Vb4Nc8Rm1Ws6Yd3Kf5Hg0Jp";
const HEX = "9f3c71e8a4d25b06";
const b64 = (value: string) => Buffer.from(value).toString("base64url");
const jwt = `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64('{"sub":"user-83","iat":1786760035}')}.${MIXED}${MIXED.slice(0, 11)}`;
const keyBlock = (body: string) => ["-----BEGIN RSA PRIVATE", " KEY-----\n", body, "\n-----END RSA PRIVATE", " KEY-----"].join("");

const TOKENS: [name: string, token: string][] = [
  ["AWS access key", "AK" + "IA" + "Q7ZT2LX9VB4NC8RM"],
  ["AWS access key", "AS" + "IA" + "Q7ZT2LX9VB4NC8RM"],
  ["GitHub token", "gh" + "p_" + MIXED + "aB3xY"],
  ["GitHub token", "gh" + "s_" + MIXED + "aB3xY"],
  ["GitHub token", "github" + "_pat_" + "11AB" + MIXED + "_" + MIXED],
  ["GitLab token", "gl" + "pat-" + MIXED.slice(0, 20)],
  ["Slack token", "xo" + "xb-" + "284719365028-" + MIXED],
  ["Stripe key", "sk" + "_live_" + MIXED],
  ["Stripe key", "rk" + "_live_" + MIXED],
  ["Stripe key", "wh" + "sec_" + MIXED],
  ["Google key", "AI" + "za" + "Sy" + MIXED + "a4"],
  ["npm token", "np" + "m_" + MIXED + "aB3x"],
  ["SendGrid key", "S" + "G." + MIXED.slice(0, 22) + "." + MIXED + "aB3xY7w"],
  ["Twilio key", "S" + "K" + HEX + "7b1e90c4d8f25a36"],
  ["Telegram bot token", "7284" + "619305:" + "AA" + MIXED + "aB"],
  ["obstack key", "ok" + "_live_" + HEX + "7b1e90c4d8f25a36" + HEX + "c0d47b1e95f28a36"],
  ["API key", "s" + "k-" + "proj-" + MIXED],
  ["API key", "s" + "k-" + MIXED + MIXED.slice(0, 16)],
  ["JWT", jwt],
];

test("a known token is hidden wherever it stands, and is a finding", () => {
  for (const [name, token] of TOKENS) {
    const hidden = `[hidden: ${name}]`;
    assert.equal(maskSecrets(`call failed with ${token}, giving up`), `call failed with ${hidden}, giving up`);
    assert.equal(maskSecrets(`{"note":"first\\n${token}"}`), `{"note":"first\\n${hidden}"}`);
    assert.equal(maskSecrets(`(${token})`), `(${hidden})`);
    assert.ok(!maskSecrets(`?q=a%20${token}&page=2`).includes(token), name);
    assert.deepEqual(findSecrets(`const client = make("${token}");`), [name]);
  }
});

test("a private key is hidden whole, also on one line and when its end is missing", () => {
  const body = `${MIXED}${MIXED}\n${MIXED}/${MIXED}+==`;
  assert.equal(maskSecrets(`before\n${keyBlock(body)}\nafter`), "before\n[hidden: private key]\nafter");
  assert.equal(maskSecrets(`{"k":"${keyBlock(body).replaceAll("\n", "\\n")}","n":1}`), '{"k":"[hidden: private key]","n":1}');
  const cut = maskSecrets(keyBlock(body).split("\n-----END")[0]);
  assert.equal(cut, "[hidden: private key]");
  assert.deepEqual(findSecrets(keyBlock(body)), ["private key"]);
  // Code that looks for a key holds only its first line.
  const code = `if (pem.startsWith("-----BEGIN PRIVATE ${"KEY-----"}")) load(pem);`;
  assert.equal(maskSecrets(code), code);
  assert.deepEqual(findSecrets(code), []);
});

test("only the value goes, in text, JSON, YAML, env and URL form", () => {
  const cases: [string, string][] = [
    ["password=hunter2 user=bob", "password=[hidden: password] user=bob"],
    ["login failed, password: hunter2", "login failed, password: [hidden: password]"],
    ["db_password: hunter2\nhost: db", "db_password: [hidden: password]\nhost: db"],
    ['{"password":"hunter2","user":"bob"}', '{"password":"[hidden: password]","user":"bob"}'],
    ['{"password":"correct horse battery","n":1}', '{"password":"[hidden: password]","n":1}'],
    ['{\\"password\\":\\"hunter2\\",\\"n\\":1}', '{\\"password\\":\\"[hidden: password]\\",\\"n\\":1}'],
    ['{"password":"say \\"hi\\" now","n":1}', '{"password":"[hidden: password]","n":1}'],
    ["{'password': 'hunter2', 'n': 1}", "{'password': '[hidden: password]', 'n': 1}"],
    ['"api_key": "abc-def-1"', '"api_key": "[hidden: API key]"'],
    ["apiKey: abc-def-1", "apiKey: [hidden: API key]"],
    ["X-Api-Key: abc-def-1", "X-Api-Key: [hidden: API key]"],
    ["token: 83ab-22", "token: [hidden: token]"],
    ["export DB_PASSWORD=mypassword", "export DB_PASSWORD=[hidden: password]"],
    ["GET /a?access_token=abc123&page=2", "GET /a?access_token=[hidden: token]&page=2"],
    ["next=%2Fa%3Ftoken%3Dabc123%26page%3D2", "next=%2Fa%3Ftoken%3D[hidden: token]%26page%3D2"],
    ["Password=hunter2;User Id=sa", "Password=[hidden: password];User Id=sa"],
    ["client_secret=abc123", "client_secret=[hidden: secret]"],
    ["PHPSESSID=abc123; theme=dark", "PHPSESSID=[hidden: session id]; theme=dark"],
    ["mysql --password hunter2 -h db", "mysql --password [hidden: password] -h db"],
    ["<Password>hunter2</Password>", "<Password>[hidden: password]</Password>"],
    ["{Password:hunter2 Name:bob}", "{Password:[hidden: password] Name:bob}"],
    [`aws_secret_access_key = ${MIXED}/a+b4cdef`, "aws_secret_access_key = [hidden: secret]"],
  ];
  for (const [text, wanted] of cases) assert.equal(maskSecrets(text), wanted);
});

test("headers: the scheme stays, the rest goes", () => {
  const cases: [string, string][] = [
    ["Authorization: Bearer abc.def-1", "Authorization: Bearer [hidden: authorization]"],
    ['curl -H "Authorization: Basic dXNlcjpwYXNz" https://x.y', 'curl -H "Authorization: Basic [hidden: authorization]" https://x.y'],
    ["authorization: 'Bearer abc.def-1'", "authorization: 'Bearer [hidden: authorization]'"],
    ['["authorization","Bearer zzz9"]', '["authorization","Bearer [hidden: authorization]"]'],
    ['"authorization":["Token abc123def"]', '"authorization":["Token [hidden: authorization]"]'],
    ["map[Authorization:[Bearer abc123456789] Accept:[*/*]]", "map[Authorization:[Bearer [hidden: authorization]] Accept:[*/*]]"],
    ["Cookie: theme=dark; sid=abc123\nHost: a.b", "Cookie: [hidden: cookie]\nHost: a.b"],
    ["Set-Cookie: sid=abc123; Path=/; HttpOnly", "Set-Cookie: [hidden: cookie]"],
    ['{"cookie":"theme=\\"dark\\"; sid=abc123","host":"a.b"}', '{"cookie":"[hidden: cookie]","host":"a.b"}'],
    ["sent Bearer abcdef123456 to it", "sent Bearer [hidden: authorization] to it"],
  ];
  for (const [text, wanted] of cases) assert.equal(maskSecrets(text), wanted);
  assert.doesNotMatch(maskSecrets('Authorization: Digest username="ann", nonce="a1", response="6629fae49393"'), /6629|ann/);
});

test("forms that common software writes", () => {
  const word = "hun" + "ter2";
  const cases: [string, string][] = [
    // A raw request inside of a JSON line.
    ['{"raw":"GET / HTTP/1.1\\r\\nCookie: sid=abc123; a=b\\r\\nHost: a.b"}', '{"raw":"GET / HTTP/1.1\\r\\nCookie: [hidden: cookie]\\r\\nHost: a.b"}'],
    ['{"raw":"GET /\\nAuthorization: abc123def456\\nHost: a.b"}', '{"raw":"GET /\\nAuthorization: [hidden: authorization]\\nHost: a.b"}'],
    // One text for each cookie, in JSON and as Node prints it.
    ['{"set-cookie":["theme=dark; Path=/","sid=abc123; HttpOnly"],"n":1}', '{"set-cookie":["[hidden: cookie]"],"n":1}'],
    ['{\\"set-cookie\\":[\\"theme=dark\\",\\"sid=abc123\\"],\\"n\\":1}', '{\\"set-cookie\\":[\\"[hidden: cookie]\\"],\\"n\\":1}'],
    ["  'set-cookie': [\n    'theme=dark; Path=/',\n    'sid=abc123; HttpOnly'\n  ],\n  n: 1", "  'set-cookie': [\n    '[hidden: cookie]'\n  ],\n  n: 1"],
    // The name of a password in the mail library of Node, and in many settings.
    [`auth: { user: 'bob', pass: '${word}' }`, "auth: { user: 'bob', pass: '[hidden: password]' }"],
    [`{"user":"bob","pass":"${word}"}`, '{"user":"bob","pass":"[hidden: password]"}'],
    [`dbPass=${word}`, "dbPass=[hidden: password]"],
    // Settings of an app.
    [`APP_KEY=${MIXED}`, "APP_KEY=[hidden: API key]"],
    [`"STRIPE_KEY": "${MIXED}"`, '"STRIPE_KEY": "[hidden: API key]"'],
    [`DB_PASSWORD=kT4(${MIXED}`, "DB_PASSWORD=[hidden: password]"],
    // A name and its value in a list.
    ["rawHeaders: [ 'X-Api-Key', 'abc-def-1', 'Host', 'a.b' ]", "rawHeaders: [ 'X-Api-Key', '[hidden: API key]', 'Host', 'a.b' ]"],
    ["[\n  'x-api-key',\n  'abc-def-1',\n]", "[\n  'x-api-key',\n  '[hidden: API key]',\n]"],
    ["(b'x-api-key', b'abc-def-1')", "(b'x-api-key', b'[hidden: API key]')"],
    [`spawnargs: ["--password","${word}","-h"]`, 'spawnargs: ["--password","[hidden: password]","-h"]'],
    // Somebody's text in front of the name that looks like the beginning of a mark.
    [`agent "[hidden: 1" password=${word}`, 'agent "[hidden: 1" password=[hidden: password]'],
  ];
  for (const [text, wanted] of cases) {
    assert.equal(maskSecrets(text), wanted);
    assert.equal(maskSecrets(wanted), wanted, "masking twice");
  }
  assert.equal(maskField("smtp.pass", word), "[hidden: password]");
  assert.equal(maskField("process.env.APP_KEY", MIXED), "[hidden: API key]");
  for (const name of ["password ", "password:", 'db["password"] =', "Cookie: "]) assert.match(maskField(name, "made up"), /^\[hidden: \w+\]$/, name);
});

test("names that only look like those of a secret", () => {
  for (const text of [
    "tests pass: 12", "first pass: ok", "pass: true", "bypass=eu1-abc123", "compass: n0rth-w3st", "BYPASS=abc123", "passes: 12",
    "cache_key=user-83-settings-4f1b9c2e", "CACHE_KEY=user", "object_key: uploads/2026/12/report-83.pdf",
    "const TOKEN = readToken(file1)", "API_KEY=getKey(1)", "['password', 'email', 'name']", '["token", "line 5 of the file"]', "required: ['x-api-key', 'host']",
  ]) assert.equal(maskSecrets(text), text);
  assert.equal(maskField("job.bypass", "abc123"), "abc123");
  assert.equal(maskField("cache_key", `user-83-${MIXED}`), `user-83-${MIXED}`);
  // A change that adds one of these is not stopped by its name alone.
  assert.deepEqual(findSecrets(`PARTITION_KEY=${MIXED}`), []);
});

test("a password in an address goes, and the address stays", () => {
  const cases: [string, string][] = [
    ["postgres://app:hunter2@db.internal:5432/shop?ssl=1", "postgres://app:[hidden: password]@db.internal:5432/shop?ssl=1"],
    ["redis://:hunter2@cache:6379/0", "redis://:[hidden: password]@cache:6379/0"],
    ["amqp://app:p@ss@mq:5672", "amqp://app:[hidden: password]@mq:5672"],
    ["mongodb+srv://app:hunter2@a.b/c", "mongodb+srv://app:[hidden: password]@a.b/c"],
    ['{"dsn":"postgres:\\/\\/app:hunter2@db\\/shop"}', '{"dsn":"postgres:\\/\\/app:[hidden: password]@db\\/shop"}'],
  ];
  for (const [text, wanted] of cases) assert.equal(maskSecrets(text), wanted);
  for (const same of ["http://localhost:3000/a@b", "https://example.com/users/@me", "postgres://${USER}:${PASSWORD}@db/shop"]) assert.equal(maskSecrets(same), same);
});

test("webhook addresses keep their host", () => {
  const path = ["T02AB4CD6", "B03EF5GH7", MIXED.slice(0, 24)].join("/");
  assert.equal(maskSecrets(`POST https://hooks.slack.com/services/${path} 404`), "POST https://hooks.slack.com/services/[hidden: Slack webhook] 404");
  assert.deepEqual(findSecrets(`url = "https://hooks.slack.com/services/${path}"`), ["Slack webhook"]);
});

test("card numbers by their check sum, and email addresses", () => {
  assert.equal(maskSecrets("card 4242 4242 4242 4242 declined"), "card [hidden: card number] declined");
  assert.equal(maskSecrets("card 378282246310005."), "card [hidden: card number].");
  assert.equal(maskSecrets("mail to ann.bell+x@corp.example failed"), "mail to [hidden: email] failed");
  assert.equal(maskSecrets("?to=ann%40corp.example&n=1"), "?to=[hidden: email]&n=1");
  for (const same of [
    "order 4242424242424241",
    "at 1786760035674781468",
    "at 1786760035674",
    "logo@2x.png",
    "git@github.com:acme/shop.git",
    "@scope/package@1.2.3",
    "span 0.4242424242424242",
  ])
    assert.equal(maskSecrets(same), same);
});

test("ordinary text and code stay as they are", () => {
  const same = [
    "password: string",
    "password?: string | undefined;",
    "token = getToken()",
    "const token = await getToken(user);",
    "const token = req.body.token;",
    "token: authToken,",
    "connect(password=password)",
    "const secret = process.env.SECRET;",
    'password: "${PASSWORD}"',
    "PASSWORD=$DB_PASSWORD",
    "password: <your password>",
    "token := os.Getenv(\"TOKEN\")",
    "if (token === undefined) return;",
    "password: null",
    '"password": "must be at least 8 characters"',
    '"credentials": "include"',
    "invalid password: user not found",
    'password authentication failed for user "app"',
    "Unexpected token } in JSON at position 12",
    "Unexpected token: '<'",
    "max_tokens: 1000, token_count=512, total_tokens: 90210",
    "PWD=/srv/app",
    "secretKeyRef:\n  name: db",
    "the token expired and the password was reset",
    "sk-loading-indicator-wrapper-item",
    "Bearer authentication-required-for-this",
    "trace 4bf92f3577b34da6a3ce929d0e0e4736 span 00f067aa0ba902b7",
    "commit 356a192b7913b04c54574d18c28d46e6395428ab",
    "id 3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "GET /api/orders/83?sort=price&dir=asc 500 in 34ms",
    "duplicate key value violates unique constraint \"orders_pkey\"",
    "",
  ];
  for (const text of same) assert.equal(maskSecrets(text), text);
});

test("masking twice changes nothing", () => {
  const all = [
    ...TOKENS.map(([, token]) => `x=${token} token: ${token} "password":"${token}" Bearer ${token}`),
    "Authorization: Bearer abc123def456",
    "Cookie: a=1; b=2",
    "postgres://app:hunter2@db/shop password=hunter2, token=a,b;c",
    `{\\"token\\":\\"ab12cd\\"} mail ann@corp.example`,
    "map[Authorization:[Bearer abc123456789] X-Api-Key:[k1234]]",
    keyBlock(MIXED),
  ];
  for (const text of all) {
    const once = maskSecrets(text);
    assert.equal(maskSecrets(once), once);
    assert.deepEqual(findSecrets(once), []);
  }
});

const HEX_KEY = HEX + "7b1e90c4d8f25a36";

test("a secret that a sentence tells is hidden, and the sentence stays", () => {
  const X = MIXED.slice(0, 12);
  const cases: [string, string][] = [
    [`the admin password is ${X}`, "the admin password is [hidden: password]"],
    [`password is: ${X}`, "password is: [hidden: password]"],
    [`Password for shop: ${X}`, "Password for shop: [hidden: password]"],
    [`the password was ${X}`, "the password was [hidden: password]"],
    [`use the token ${X}`, "use the token [hidden: token]"],
    [`secret is '${X}'`, "secret is '[hidden: secret]'"],
    [`logged in with password ${X}`, "logged in with password [hidden: password]"],
    [`your API key is ${HEX_KEY}`, "your API key is [hidden: API key]"],
    // What stands around it.
    ["The password is hunter2.", "The password is [hidden: password]."],
    ["the password (hunter2) was wrong", "the password ([hidden: password]) was wrong"],
    ["the password is **hunter2**, keep it", "the password is **[hidden: password]**, keep it"],
    ["password is \u201chunter2\u201d now", "password is \u201c[hidden: password]\u201d now"],
    ['{"msg":"the password is hunter2","n":1}', '{"msg":"the password is [hidden: password]","n":1}'],
    ['{\\"msg\\":\\"the password is hunter2\\"}', '{\\"msg\\":\\"the password is [hidden: password]\\"}'],
    [`Your temporary password is:\n\n  ${X}\n\nChange it.`, "Your temporary password is:\n\n  [hidden: password]\n\nChange it."],
    ["new password is:\\nhunter2\\nbye", "new password is:\\n[hidden: password]\\nbye"],
    // What stands between.
    ['the password for user "bob" is hunter2', 'the password for user "bob" is [hidden: password]'],
    ["Password for the admin user: hunter2", "Password for the admin user: [hidden: password]"],
    ["password of the shop database has been reset to hunter2", "password of the shop database has been reset to [hidden: password]"],
    ["password changed from hunter2 to hunter3", "password changed from [hidden: password] to [hidden: password]"],
    ["reset the password to hunter2 for bob", "reset the password to [hidden: password] for bob"],
    ["the token used was ab12cd34", "the token used was [hidden: token]"],
    ["the passwords are hunter2 and hunter3, in that order", "the passwords are [hidden: password] and [hidden: password], in that order"],
    ["dbPassword is still hunter2", "dbPassword is still [hidden: password]"],
    ["credentials are admin/hunter2", "credentials are [hidden: credential]"],
    // Without letters and digits both.
    ["the password is Winter!Storm", "the password is [hidden: password]"],
    ["the passcode is 482133", "the passcode is [hidden: password]"],
    [`the token is ${"qZtLxVbNcRmWsYdKfHgJp"}`, "the token is [hidden: token]"],
    ["the password is 'swordfish'", "the password is '[hidden: password]'"],
    ["the passphrase is 'correct horse battery staple'", "the passphrase is '[hidden: password]'"],
    // A known shape keeps its own name.
    [`the token is ${TOKENS[2][1]} and ab12cd34`, "the token is [hidden: GitHub token] and [hidden: token]"],
  ];
  for (const [text, wanted] of cases) {
    assert.equal(maskSecrets(text), wanted);
    assert.equal(maskSecrets(wanted), wanted);
  }
});

test("what a sentence says about a secret stays readable", () => {
  const same = [
    "the password is wrong",
    "password is required",
    "token is expired",
    "the secret was not found",
    "The password is incorrect. 3 attempts left.",
    "password is too short (minimum is 8 characters)",
    "the password must be at least 12 characters",
    "password is 8 characters long, and 12 are needed",
    "the password was 90 days old",
    "the password is 1024 bits long, and was 86400 seconds old",
    "the password is set, and the user is active",
    "the password was changed 14 days ago by user42",
    'DB_PASSWORD is set ("disabling network access for the user app")',
    "NEW_TOKEN Token=0304",
    "the password is 'required'",
    "password is \"not set\"",
    'the password is " + password + "',
    "token is 15m old and was refreshed 3 times",
    "the token is valid until 2026-12-26T20:57:04Z",
    "the token was 2026-12-26T20:57:04Z",
    "max token is 128k, and the prompt has 131072",
    "the token is RS256-signed, and the password is SHA-256 hashed",
    "the token is JWT, the secret is base64 and the key is utf-8",
    "API key is v2, access token v1beta1 is gone",
    "the secret is in /run/secrets/db1",
    "the secret is /run/secrets/db1",
    "the token is DB_TOKEN_2 in the environment",
    "the token is req.headers.token",
    "Password for user: ann83",
    "invalid password for user=ann83 ip=203.0.113.5",
    "invalid password for account ann83: status=401",
    "Password for shop: ORA-28000: the account is locked",
    "could not refresh the token for shop: AADSTS70008: The refresh token has expired",
    "token for request 8f3ab2c1 expired, trace is 4bf92f3577b34da6a3ce929d0e0e4736",
    "the token for ann83 expired and the request was 8f3ab2c1",
    "no token for ann83 and the request was 8f3ab2c1",
    "no token for order 83ab41c2: timeout after 30s",
    "sent the token to worker42",
    "the password to server12 was asked for twice",
    "Failed password for root from 203.0.113.5 port 51234 ssh2",
    "Failed password for invalid user admin from 203.0.113.5 port 51234 ssh2",
    "Accepted password for deploy from 203.0.113.5 port 4711 ssh2",
    "fatal: could not read Password for 'https://github.com': terminal prompts disabled",
    'FATAL: password authentication failed for user "app2"',
    "ERROR 1045 (28000): Access denied for user 'app'@'10.0.0.7' (using password: YES)",
    'MountVolume.SetUp failed for volume "certs": secret "shop-tls-2" not found',
    "secret shop-db-v2 not found in namespace shop",
    'secrets "registry-login1" is forbidden: User "system:serviceaccount:shop:api" cannot get it',
    "secret order-service-7d9f8b6c5-x2x9z was rotated",
    "refresh token job42 started, token bucket1 is full",
    "rate limit: login 10/min, password 5/min",
    "used 1204 tokens, 812 of them cached",
    "SyntaxError: Unexpected token a1b2c3 in JSON at position 12",
    "* send the API key ([2b75b49](https://github.com/acme/shop/commit/2b75b497792ab23c7cac350829354a0027a93246))",
    "no longer needs a token [`36c0220`](https://github.com/acme/shop/commit/36c0220)",
    "change the password (D710), never its secret (D487/D491)",
    "func open(name string, password *uint16, token [16]byte) error",
    "function isComma(found): found is CommaToken; // token is CommaToken$1",
    "authenticationMD5Password AuthenticationMD5Password",
  ];
  for (const text of same) assert.equal(maskSecrets(text), text);
});

test("in a change, a sentence stops only what is certain", () => {
  for (const [text, name] of [
    [`+  // the admin password is ${MIXED}`, "password"],
    [`+  log("logged in with password ${MIXED}");`, "password"],
    [`+  # Password for shop: ${MIXED}`, "password"],
    [`+  // use the token ${MIXED}`, "token"],
    [`+  Your API key is ${HEX_KEY}.`, "API key"],
  ])
    assert.deepEqual(findSecrets(text), [name], text);
  for (const text of [
    // Short, or made up: `maskSecrets` hides these, and the page asks a person to look.
    "+  // the admin password is hunter2",
    "+  expect(log).toContain('the token is ab12cd34');",
    "+  // the password is example-password-1234",
    "+  the password is 'correct horse battery staple'",
    // Behind the bare name, digits and a to f are mostly a commit, a trace or a digest.
    `+  // see the token ${HEX_KEY}`,
    "+* send the token ([2b75b497792ab23c7cac](https://github.com/acme/shop/commit/2b75b497792ab23c7cac350829354a0027a93246))",
    `+  // the secret is sha256:${HEX_KEY}${HEX_KEY}`,
    "+  // the token is process.env.TOKEN_2",
  ])
    assert.deepEqual(findSecrets(text), [], text);
});

test("a finding is certain: examples, types and names in a code change are none", () => {
  const fine = [
    "+  password: string;",
    '+  password: "password",',
    '+  const password = "test1234";',
    '+  token: "your-token-here",',
    '+  apiKey: "test-api-key-123456",',
    `+  AWS_ACCESS_KEY_ID=${"AK" + "IA"}IOSFODNN7EXAMPLE`,
    '+  url: "postgres://postgres:postgres@localhost:5432/app",',
    "+  # maintainer: ann@corp.example",
    "+  card: 4242424242424242",
    "+  const token = createHash('sha256').update(input).digest('hex');",
    "+  integrity: sha512-" + MIXED + MIXED + "==",
    '+  "tokenKey": "session.token.current.value1",',
    `+  "resolved": "https://registry.npmjs.org/a/-/a-1.0.0.tgz#356a192b7913b04c54574d18c28d46e6395428ab"`,
  ];
  for (const text of fine) assert.deepEqual(findSecrets(text), [], text);
});

test("a finding by its name, and the value is never told", () => {
  const cases: [string, string][] = [
    [`+  api_key = "${MIXED}"`, "API key"],
    [`+  DB_PASSWORD=${MIXED}`, "password"],
    [`+  url: "postgres://app:${MIXED}@db.shop.io/app"`, "password"],
    [`+  Authorization: Bearer ${MIXED}`, "authorization"],
    [`+  aws_secret_access_key = ${MIXED}/a+b4cdef`, "secret"],
  ];
  for (const [text, name] of cases) assert.deepEqual(findSecrets(text), [name], text);
  const all = cases.map(([text]) => text).join("\n");
  assert.ok(!JSON.stringify(findSecrets(all)).includes(MIXED));
  // Each name once.
  assert.deepEqual(findSecrets(`${cases[0][0]}\n${cases[0][0]}`), ["API key"]);
});

test("a field whose name says it is a secret", () => {
  assert.equal(maskField("http.request.header.authorization", "abc123"), "[hidden: authorization]");
  assert.equal(maskField("http.request.header.cookie", '["sid=abc123"]'), "[hidden: cookie]");
  assert.equal(maskField("db.password", "correct horse"), "[hidden: password]");
  assert.equal(maskField("app.note", "password=hunter2"), "password=[hidden: password]");
  assert.equal(maskField("gen_ai.usage.input_tokens", "812"), "812");
  assert.equal(maskField("http.route", "/login"), "/login");
});

/** Text made to keep a careless expression busy: each a run that nearly matches, over and over. */
const HOSTILE: Record<string, string> = {
  letters: "a",
  digits: "4",
  "card groups": "4242 ",
  spaces: " ",
  "slashes the other way": "\\",
  quotes: '"',
  "escaped quotes": '\\"',
  dashes: "-",
  "key starts": "-----BEGIN PRIVATE " + "KEY-----",
  "key starts and lines": "-----BEGIN PRIVATE " + "KEY-----\nabcd\n",
  "key ends": "-----END",
  "JWT starts": "eyJ",
  "JWT starts with dashes": "-eyJ",
  "JWT parts": "eyJhbGciOiJ.",
  "JWT dots": "eyJaaaaaaaaaa.aa.aa.aa.aa",
  addresses: "a@",
  "address dots": "a.",
  "address hosts": "a@a.",
  "encoded address": "a%40a.",
  schemes: "a://",
  "schemes and names": "a://b:",
  "schemes and signs": "a://b:c@",
  "scheme letters": "a+",
  names: "password",
  "names and signs": "password=",
  "names and colons": "password: ",
  "names and open quotes": 'password="',
  "names and escaped quotes": 'password=\\"',
  "names and commas": "password=a,",
  "names with only a space": "password ",
  "names and marks": "password=[hidden: ",
  "names and objects": "password:{",
  "names and templates": "password:${",
  "names and calls": "password:f(",
  "names and tags": "token=<a>",
  "names and names": "token=token",
  "names and sentences": 'password="must ',
  marks: "[hidden: ",
  "marks and names": "[hidden: password",
  secrets: "secret_access_key",
  settings: "A_KEY=1",
  "names that end in pass": "pass=.",
  "names that are pass": "Pass:",
  "headers": "cookie: ",
  "header signs": 'cookie: a="',
  "headers with a list": 'cookie:[\\"${=","',
  "auth headers": "authorization: bearer ",
  bearers: "bearer ",
  tags: "<password>",
  "open tags": "<a",
  "underscores": "_",
  "token starts": "gh" + "p_",
  "slack starts": "xo" + "xb-",
  "sendgrid starts": "S" + "G.",
  "webhook starts": "hooks.slack.com/services/",
  "bot numbers": "123456789:AA",
  percent: "%3D",
  "told values": "password is a1b2 ",
  "told links": "password is ",
  "told links and lines": "password is:\n",
  "told states": "password has been reset ",
  "told fillers": "password is now still ",
  "told places": "password for ",
  "told long places": "password for a b c d e ",
  "told places and dots": "password for a.b.c.,;: ",
  "told directions": "reset the token to ",
  "told rows": "password is hunter2 and hunter3, ",
  "told quotes": "password is '",
  "told brackets": "password (((",
  "names side by side": "token token ",
  "told names": "tokens1 ",
  "link words": " is",
  commas: "a,",
  semicolons: ";a=",
  brackets: "[",
  braces: "{",
  lines: "\n",
  accents: "é",
};

test("hostile text of 200,000 characters takes no longer than other text", { timeout: 120_000 }, () => {
  const slow: string[] = [];
  const wraps = ["password: ", "the password is ", "password for ", '"token":"', "cookie: ", "https://u:", "authorization: digest "];
  for (const [index, [name, piece]] of Object.entries(HOSTILE).entries()) {
    const text = piece.repeat(Math.ceil(200_000 / piece.length)).slice(0, 200_000);
    for (const [kind, hostile] of [
      ["alone", text],
      ["after another", `${wraps[index % wraps.length]}${text}!`],
    ]) {
      const start = performance.now();
      maskSecrets(hostile);
      findSecrets(hostile);
      const took = performance.now() - start;
      // Linear work here is well under 200 ms; quadratic work is many seconds.
      if (took > 1_500) slow.push(`${name}, ${kind}: ${Math.round(took)} ms`);
    }
  }
  assert.deepEqual(slow, []);
});
