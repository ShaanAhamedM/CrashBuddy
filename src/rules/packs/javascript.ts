import type { Rule } from '../rule-types.js';

const JS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'];
const REACT = ['.jsx', '.tsx'];

/** Rules for JavaScript and TypeScript projects (Node, Express, React and friends). */
export const JAVASCRIPT_RULES: readonly Rule[] = [
  {
    id: 'js-eval-call',
    area: 'security',
    title: 'eval() runs text as code',
    description:
      'Finds eval() calls, which run text as code and are a common way in for attackers.',
    severity: 'high',
    files: JS,
    pattern: '(?<![\\w.$])eval\\s*\\(',
    message: 'eval() runs text as code',
    fix: 'Remove eval(). Read data with JSON.parse, and use a lookup table or a normal function instead of building code from text.',
    examples: {
      bad: ['const result = eval(userInput);', "  return eval('(' + body + ')');"],
      good: [
        'const value = redis.eval(script, 0);',
        'const r = retrieval(x);',
        'await page.evaluate(() => 1);',
        '// never use eval(x)',
      ],
    },
  },
  {
    id: 'js-new-function',
    area: 'security',
    title: 'new Function() builds code from text',
    description: 'Finds new Function(...), which turns text into code the same way eval() does.',
    severity: 'high',
    files: JS,
    pattern: '\\bnew\\s+Function\\s*\\(',
    message: 'new Function() builds code from text',
    fix: 'Replace it with a normal function, or a lookup table of allowed functions chosen by name.',
    examples: {
      bad: ["const run = new Function('a', 'b', body);"],
      good: ['const el = new FunctionComponent();', 'type F = Function;'],
    },
  },
  {
    id: 'js-shell-command-from-variables',
    area: 'security',
    title: 'Shell command built from variables',
    description:
      'Finds exec() and execSync() calls whose command text is glued together from variables.',
    severity: 'high',
    files: JS,
    pattern:
      '(?:(?<![\\w$.])|(?<=\\b(?:child_process|childProcess|cp)\\.))(?:exec|execSync)\\s*\\(\\s*(?:`[^`]*\\$\\{|[^,)]*\\+)',
    message: 'a shell command is built from variables',
    fix: 'Use execFile or spawn with the arguments in an array, so the shell never reads them: execFile("git", ["log", branch]).',
    examples: {
      bad: [
        'exec(`ls ${dir}`);',
        "execSync('git log ' + branch);",
        "child_process.exec(cmd + ' --force', cb);",
      ],
      good: [
        "exec('ls -la');",
        "execFile('git', ['log', branch]);",
        'const m = pattern.exec(line + 1);',
      ],
    },
  },
  {
    id: 'js-dangerously-set-inner-html',
    area: 'security',
    title: 'dangerouslySetInnerHTML with a variable',
    description:
      'Finds React dangerouslySetInnerHTML that is given something other than a fixed string.',
    severity: 'medium',
    files: REACT,
    pattern:
      'dangerouslySetInnerHTML\\s*=\\s*\\{\\s*\\{\\s*__html\\s*:\\s*(?!\\s)(?!["\'`][^"\'`$]*["\'`]\\s*\\})',
    unless: 'sanitize|DOMPurify|escapeHtml|JSON\\.stringify',
    message: 'raw HTML from a variable is put on the page',
    fix: 'Show the text normally so React escapes it, or clean it first with a sanitizer such as DOMPurify.sanitize(html).',
    examples: {
      bad: ['<div dangerouslySetInnerHTML={{ __html: post.body }} />'],
      good: [
        '<div dangerouslySetInnerHTML={{ __html: "<b>hi</b>" }} />',
        '<div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />',
        '<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data) }} />',
      ],
    },
  },
  {
    id: 'js-inner-html-assignment',
    area: 'security',
    title: 'innerHTML set from a variable',
    description:
      'Finds innerHTML and outerHTML being set from something other than a fixed string.',
    severity: 'medium',
    files: JS,
    pattern:
      '\\.(?:innerHTML|outerHTML)\\s*\\+?=(?!=)\\s*(?:[A-Za-z_$][\\w$.\\[\\]]*\\s*;?\\s*$|[^;]*\\$\\{|[\'"][^\'"]*[\'"]\\s*\\+\\s*[\\w$(])',
    unless: 'sanitize|DOMPurify|escapeHtml',
    message: 'HTML from a variable is put on the page',
    fix: 'Set textContent instead, build the elements with document.createElement, or clean the HTML with a sanitizer first.',
    examples: {
      bad: [
        'el.innerHTML = userComment;',
        'list.innerHTML += `<li>${item.name}</li>`;',
        "el.innerHTML = '<p>' + message + '</p>';",
      ],
      good: [
        "el.innerHTML = '';",
        "box.innerHTML = '<b>ok</b>';",
        'grid.innerHTML = `\n  <div class="card"></div>\n`;',
        'list.innerHTML = items.map((item) => `',
        'if (a.innerHTML == b) {}',
        'el.innerHTML = DOMPurify.sanitize(html);',
      ],
    },
  },
  {
    id: 'js-tls-verification-off',
    area: 'security',
    title: 'HTTPS certificate checks turned off',
    description: 'Finds code that stops Node from checking HTTPS certificates.',
    severity: 'high',
    files: JS,
    pattern: 'rejectUnauthorized\\s*:\\s*false|NODE_TLS_REJECT_UNAUTHORIZED\\s*[=:]\\s*[\'"]?0',
    message: 'HTTPS certificates are not checked',
    fix: 'Remove the setting. If you use a private certificate authority, add it with the ca option instead of turning checks off.',
    examples: {
      bad: [
        'const agent = new https.Agent({ rejectUnauthorized: false });',
        "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';",
      ],
      good: ['const agent = new https.Agent({ rejectUnauthorized: true });'],
    },
  },
  {
    id: 'js-math-random-secret',
    area: 'security',
    title: 'Math.random() used for a secret value',
    description: 'Finds tokens, codes and passwords made with Math.random(), which can be guessed.',
    severity: 'medium',
    files: JS,
    flags: 'i',
    pattern:
      '(?:token|secret|password|passwd|otp|nonce|apikey|api_key|sessionid|session_id)\\w*\\s*[:=][^;]*Math\\.random\\s*\\(',
    message: 'a secret value is made with Math.random()',
    fix: 'Use crypto.randomBytes(32).toString("hex") or crypto.randomInt() from node:crypto, which cannot be predicted.',
    examples: {
      bad: [
        'const resetToken = Math.random().toString(36).slice(2);',
        '  otp: Math.floor(Math.random() * 1000000),',
      ],
      good: [
        'const delay = Math.random() * 100;',
        'const token = crypto.randomBytes(32).toString("hex");',
      ],
    },
  },
  {
    id: 'js-jwt-expiry-ignored',
    area: 'security',
    title: 'Login tokens never expire when checked',
    description: 'Finds jsonwebtoken checks that ignore the token expiry date.',
    severity: 'medium',
    files: JS,
    pattern: 'ignoreExpiration\\s*:\\s*true',
    message: 'token expiry is ignored',
    fix: 'Remove ignoreExpiration: true so expired tokens are refused, and use a refresh flow for long sessions.',
    examples: {
      bad: ['jwt.verify(token, key, { ignoreExpiration: true });'],
      good: ['jwt.verify(token, key, { ignoreExpiration: false });'],
    },
  },
  {
    id: 'js-jwt-algorithm-none',
    area: 'security',
    title: 'Login tokens accepted without a signature',
    description:
      'Finds jsonwebtoken settings that allow the "none" algorithm, so anyone can forge a token.',
    severity: 'critical',
    files: JS,
    pattern: 'algorithms\\s*:\\s*\\[[^\\]]*[\'"]none[\'"]',
    message: 'tokens with no signature are accepted',
    fix: 'List only real algorithms, for example algorithms: ["HS256"].',
    examples: {
      bad: ["jwt.verify(token, key, { algorithms: ['HS256', 'none'] });"],
      good: ["jwt.verify(token, key, { algorithms: ['HS256'] });"],
    },
  },
  {
    id: 'js-jwt-weak-secret',
    area: 'security',
    title: 'Login tokens signed with an obvious secret',
    description:
      'Finds jsonwebtoken calls that use a made-up secret such as "secret" or "changeme".',
    severity: 'high',
    files: JS,
    flags: 'i',
    pattern:
      'jwt\\.(?:sign|verify)\\s*\\([^)]*,\\s*[\'"](?:secret|changeme|password|123456|your[-_ ]?secret\\w*|my[-_]?secret\\w*|jwt[-_]?secret|supersecret\\w*)[\'"]',
    message: 'tokens are signed with an obvious secret',
    fix: 'Read a long random secret from an environment variable, and change it now because anyone who guessed it can forge logins.',
    examples: {
      bad: ["const token = jwt.sign({ id: user.id }, 'secret');", 'jwt.verify(t, "changeme")'],
      good: ['const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET);'],
    },
  },
  {
    id: 'js-cors-any-origin-with-credentials',
    area: 'security',
    title: 'Any website can call the API with logged-in cookies',
    description: 'Finds CORS settings that allow every origin and also allow credentials.',
    severity: 'high',
    files: JS,
    pattern: 'origin\\s*:\\s*(?:true|[\'"]\\*[\'"])',
    requiresInFile: 'credentials\\s*:\\s*true',
    message: 'every origin is allowed together with credentials',
    fix: 'List the exact origins you trust, for example origin: ["https://app.example.com"], when credentials are on.',
    examples: {
      bad: ['app.use(cors({\n  origin: true,\n  credentials: true,\n}));'],
      good: [
        "app.use(cors({ origin: 'https://app.example.com', credentials: true }));",
        "app.use(cors({ origin: '*' }));",
      ],
    },
  },
  {
    id: 'js-cors-open-by-default',
    area: 'security',
    title: 'cors() with no options lets any website call the API',
    description: 'Finds cors() used with no settings, which allows every origin.',
    severity: 'low',
    files: JS,
    pattern: '(?<![\\w$.])cors\\s*\\(\\s*\\)',
    message: 'cors() allows every origin',
    fix: 'Pass the origins you trust, for example cors({ origin: ["https://app.example.com"] }), unless the API is meant to be public.',
    examples: {
      bad: ['app.use(cors());'],
      good: ["app.use(cors({ origin: 'https://app.example.com' }));"],
    },
  },
  {
    id: 'js-static-serves-project-root',
    area: 'security',
    title: 'The whole project folder is served as static files',
    description:
      'Finds express.static pointed at the project root, which would serve package.json, .env and source code.',
    severity: 'high',
    files: JS,
    pattern:
      'express\\.static\\s*\\(\\s*(?:[\'"](?:\\.\\/?|\\.\\.\\/?|\\/)[\'"]|__dirname\\s*\\)|process\\.cwd\\(\\)\\s*\\))',
    message: 'the project root is served as static files',
    fix: 'Serve only a public folder: express.static(path.join(__dirname, "public")), and keep secrets and source files out of it.',
    examples: {
      bad: [
        "app.use(express.static('.'));",
        'app.use(express.static(__dirname));',
        'app.use(express.static(process.cwd()));',
      ],
      good: [
        "app.use(express.static(path.join(__dirname, 'public')));",
        "app.use(express.static('public'));",
      ],
    },
  },
  {
    id: 'js-cookie-not-secure',
    area: 'security',
    title: 'Session cookie sent over plain HTTP',
    description: 'Finds session and cookie settings with secure: false.',
    severity: 'medium',
    files: JS,
    pattern: 'secure\\s*:\\s*false',
    requiresInFile: 'express-session|cookie-session|res\\.cookie|cookie\\s*:',
    unlessInFile: 'nodemailer|createTransport',
    message: 'the cookie is not marked secure',
    fix: 'Use secure: process.env.NODE_ENV === "production" so cookies only travel over HTTPS in production.',
    examples: {
      bad: ['app.use(session({ secret: s, cookie: { secure: false, httpOnly: true } }));'],
      good: [
        "app.use(session({ cookie: { secure: process.env.NODE_ENV === 'production' } }));",
        'const mail = nodemailer.createTransport({ host, port: 587, secure: false });',
      ],
    },
  },
  {
    id: 'js-cookie-not-http-only',
    area: 'security',
    title: 'Session cookie readable by page scripts',
    description: 'Finds cookie settings with httpOnly: false.',
    severity: 'medium',
    files: JS,
    pattern: 'httpOnly\\s*:\\s*false',
    message: 'the cookie can be read by scripts on the page',
    fix: 'Set httpOnly: true so a script injected into the page cannot steal the cookie.',
    examples: {
      bad: ["res.cookie('sid', id, { httpOnly: false });"],
      good: ["res.cookie('sid', id, { httpOnly: true });"],
    },
  },
  {
    id: 'js-sql-built-from-variables',
    area: 'security',
    title: 'SQL built from variables (SQL injection)',
    description: 'Finds database calls whose SQL text is glued together from variables.',
    severity: 'high',
    files: JS,
    pattern: '\\.(?:query|execute|raw)\\s*\\(\\s*(?:`[^`]*\\$\\{|(?:\'[^\']*\'|"[^"]*")\\s*\\+)',
    message: 'SQL text is built from variables',
    fix: 'Pass the values as parameters: db.query("SELECT * FROM users WHERE id = $1", [id]). Never join user input into the SQL text.',
    examples: {
      bad: [
        'db.query(`SELECT * FROM users WHERE id = ${id}`);',
        "pool.query('SELECT * FROM t WHERE name = ' + name);",
        'knex.raw(`select * from x where a = ${a}`);',
      ],
      good: [
        "db.query('SELECT * FROM users WHERE id = $1', [id]);",
        'db.query(sql`SELECT * FROM users WHERE id = ${id}`);',
      ],
    },
  },
  {
    id: 'js-prisma-unsafe-raw',
    area: 'security',
    title: 'Prisma raw query built from variables',
    description: 'Finds $queryRawUnsafe and $executeRawUnsafe calls whose SQL is glued together.',
    severity: 'high',
    files: JS,
    pattern: '\\$(?:queryRawUnsafe|executeRawUnsafe)\\s*\\(\\s*(?:`[^`]*\\$\\{|[^,)]*\\+)',
    message: 'raw SQL is built from variables',
    fix: 'Use the tagged form prisma.$queryRaw`SELECT ... ${id}`, which sends the values as parameters.',
    examples: {
      bad: ["await prisma.$queryRawUnsafe(`SELECT * FROM users WHERE name = '${name}'`);"],
      good: ["await prisma.$queryRawUnsafe('SELECT 1');", 'await prisma.$queryRaw`SELECT ${id}`;'],
    },
  },
  {
    id: 'js-file-path-from-request',
    area: 'security',
    title: 'File path taken from the request (path traversal)',
    description:
      'Finds file reads, writes and downloads whose path comes straight from the request.',
    severity: 'high',
    files: JS,
    pattern:
      '(?:readFile|readFileSync|createReadStream|sendFile|unlink|unlinkSync|writeFile|writeFileSync)\\s*\\([^)]*\\breq\\.(?:query|params|body)\\b',
    message: 'a file path comes from the request',
    fix: 'Never use request input as a path. Look the file up by id, or use path.basename() and check the result stays inside your folder.',
    examples: {
      bad: [
        'fs.readFile(req.query.file, cb);',
        'res.sendFile(path.join(__dirname, req.params.name));',
      ],
      good: [
        'fs.readFile(path.join(root, safeName), cb);',
        "res.sendFile(path.join(__dirname, 'index.html'));",
      ],
    },
  },
  {
    id: 'js-open-redirect',
    area: 'security',
    title: 'Redirect to an address taken from the request',
    description: 'Finds res.redirect called with a value straight from the request.',
    severity: 'medium',
    files: JS,
    pattern: 'res\\.redirect\\s*\\(\\s*req\\.(?:query|params|body)\\b',
    message: 'the redirect address comes from the request',
    fix: 'Only redirect to paths on your own site, or check the address against a list of allowed destinations first.',
    examples: {
      bad: ['res.redirect(req.query.next);'],
      good: ["res.redirect('/login');", 'res.redirect(`/users/${req.params.id}`);'],
    },
  },
  {
    id: 'js-nosql-query-from-request',
    area: 'security',
    title: 'Database query built straight from the request (NoSQL injection)',
    description: 'Finds MongoDB and Mongoose queries given req.body or req.query directly.',
    severity: 'high',
    files: JS,
    pattern:
      '\\.(?:find|findOne|findOneAndUpdate|findOneAndDelete|updateOne|updateMany|deleteOne|deleteMany|countDocuments)\\s*\\(\\s*req\\.(?:body|query)\\s*[,)]',
    message: 'the query is the request body itself',
    fix: 'Pick the fields you expect and convert them to plain values: User.findOne({ email: String(req.body.email) }).',
    examples: {
      bad: ['const user = await User.findOne(req.body);', 'await User.find(req.query);'],
      good: ['await User.findOne({ email: String(req.body.email) });'],
    },
  },
  {
    id: 'js-mass-assignment',
    area: 'security',
    title: 'Request body saved straight into the database',
    description: 'Finds create and update calls given req.body as a whole.',
    severity: 'medium',
    files: JS,
    pattern:
      '\\.(?:create|insertOne|insertMany|updateOne|findByIdAndUpdate|findOneAndUpdate)\\s*\\(\\s*(?:[^,)]*,\\s*)?req\\.body\\s*[,)]',
    message: 'the whole request body is saved',
    fix: 'Pick the fields people may set: User.create({ name: req.body.name }). Otherwise a caller can set fields such as isAdmin.',
    examples: {
      bad: ['await User.create(req.body);', 'await User.findByIdAndUpdate(id, req.body);'],
      good: ['await User.create({ name: req.body.name });'],
    },
  },
  {
    id: 'js-logs-whole-request-or-env',
    area: 'security',
    title: 'Whole request or environment written to the logs',
    description:
      'Finds console.log of req.body, req.headers or process.env, which puts passwords and keys in logs.',
    severity: 'medium',
    files: JS,
    pattern:
      'console\\.(?:log|info|debug)\\s*\\(\\s*(?:[\'"][^\'"]*[\'"]\\s*,\\s*)?(?:req\\.(?:body|headers)|process\\.env)\\s*\\)',
    message: 'the whole request or environment is logged',
    fix: 'Log only the fields you need. Request bodies, headers and the environment hold passwords, cookies and keys.',
    examples: {
      bad: [
        'console.log(req.headers);',
        "console.log('body', req.body);",
        'console.log(process.env);',
      ],
      good: ['console.log(req.body.name);', "console.log('listening on', process.env.PORT);"],
    },
  },
  {
    id: 'js-weak-password-hash',
    area: 'security',
    title: 'Password hashed with a fast, weak function',
    description:
      'Finds passwords hashed with MD5, SHA-1 or plain SHA-256 instead of bcrypt or argon2.',
    severity: 'high',
    files: JS,
    flags: 'i',
    pattern:
      'createHash\\s*\\(\\s*[\'"](?:md5|sha1|sha256)[\'"]\\s*\\)[^;]*(?:password|passwd)|(?:password|passwd)[^;]*createHash\\s*\\(\\s*[\'"](?:md5|sha1|sha256)[\'"]|\\b(?:md5|sha1)\\s*\\(\\s*(?:req\\.body\\.)?password\\b',
    message: 'a password is hashed with a fast hash',
    fix: 'Use bcrypt, scrypt or argon2, which are made to be slow so stolen hashes are hard to crack.',
    examples: {
      bad: [
        "const hash = crypto.createHash('md5').update(password).digest('hex');",
        'const h = md5(password);',
      ],
      good: [
        "const digest = crypto.createHash('sha256').update(fileBuffer).digest('hex');",
        'const hash = await bcrypt.hash(password, 12);',
      ],
    },
  },
  {
    id: 'js-bcrypt-too-few-rounds',
    area: 'security',
    title: 'bcrypt used with too few rounds',
    description: 'Finds bcrypt cost values below 10, which are too quick to crack.',
    severity: 'medium',
    files: JS,
    pattern:
      'bcrypt(?:js)?\\.(?:hash|hashSync)\\s*\\([^()]*,\\s*[1-9]\\s*[,)]|bcrypt(?:js)?\\.(?:genSalt|genSaltSync)\\s*\\(\\s*[1-9]\\s*[,)]',
    message: 'bcrypt cost is below 10',
    fix: 'Use a cost of 12 or more: bcrypt.hash(password, 12).',
    examples: {
      bad: ['await bcrypt.hash(password, 4);', 'const salt = bcrypt.genSaltSync(8);'],
      good: ['await bcrypt.hash(password, 12);', 'await bcrypt.hash(password, 10);'],
    },
  },
  {
    id: 'js-token-in-local-storage',
    area: 'security',
    title: 'Login token kept in localStorage',
    description:
      'Finds tokens saved in localStorage, where any script injected into the page can read them.',
    severity: 'low',
    files: JS,
    pattern:
      'localStorage\\.setItem\\s*\\(\\s*[\'"](?:token|access_token|accessToken|jwt|authToken|auth_token|id_token|refresh_token)[\'"]',
    message: 'a login token is kept in localStorage',
    fix: 'Prefer an httpOnly cookie set by the server. If you must use localStorage, keep tokens short-lived and guard against XSS.',
    examples: {
      bad: ["localStorage.setItem('token', data.token);"],
      good: ["localStorage.setItem('theme', 'dark');"],
    },
  },
  {
    id: 'js-reflected-request-in-response',
    area: 'security',
    title: 'Request text written straight into the page (XSS)',
    description: 'Finds res.send of an HTML string with request input in it.',
    severity: 'medium',
    files: JS,
    pattern:
      'res\\.(?:send|write)\\s*\\(\\s*(?:`[^`]*\\$\\{\\s*req\\.(?:query|params|body)|[\'"][^\'"]*[\'"]\\s*\\+\\s*req\\.(?:query|params|body))',
    message: 'request text is put into the page without escaping',
    fix: 'Escape the text before putting it in HTML, or use a template engine that escapes by default.',
    examples: {
      bad: [
        'res.send(`<h1>Hello ${req.query.name}</h1>`);',
        "res.send('<p>' + req.query.q + '</p>');",
      ],
      good: [
        'res.send({ ok: true });',
        'res.send(`<h1>Hello ${escapeHtml(req.query.name)}</h1>`);',
      ],
    },
  },
  {
    id: 'js-react-effect-async',
    area: 'quality',
    title: 'useEffect given an async function',
    description:
      'Finds useEffect(async ...), which returns a promise where React expects a cleanup function.',
    severity: 'medium',
    files: REACT,
    pattern: '\\buseEffect\\s*\\(\\s*async\\b',
    message: 'useEffect is given an async function',
    fix: 'Call an async function inside the effect: useEffect(() => { (async () => { ... })(); }, []).',
    examples: {
      bad: ['useEffect(async () => {'],
      good: ['useEffect(() => {', 'useEffect(() => { void load(); }, []);'],
    },
  },
  {
    id: 'js-react-key-is-index',
    area: 'quality',
    title: 'React list keys use the position',
    description: 'Finds key={index}, which makes React mix up items when the list changes.',
    severity: 'low',
    files: REACT,
    pattern: '\\bkey\\s*=\\s*\\{\\s*(?:i|idx|index)\\s*\\}',
    message: 'a list key is the position in the list',
    fix: 'Use a stable id from the data: <li key={item.id}>.',
    examples: {
      bad: ['<li key={index}>{item}</li>'],
      good: ['<li key={item.id}>{item.name}</li>'],
    },
  },
  {
    id: 'js-empty-catch',
    area: 'quality',
    title: 'Errors caught and thrown away',
    description: 'Finds catch blocks with nothing inside, which hide failures.',
    severity: 'low',
    files: JS,
    pattern: '\\bcatch\\s*(?:\\(\\s*\\w*\\s*\\))?\\s*\\{\\s*\\}',
    message: 'an error is caught and ignored',
    fix: 'Log the error or handle it. If ignoring it is right, put a comment inside the block that says why.',
    examples: {
      bad: ['try { run(); } catch (e) {}', '} catch {}'],
      good: ['try { run(); } catch (e) { log(e); }'],
    },
  },
  {
    id: 'js-deprecated-buffer-constructor',
    area: 'quality',
    title: 'Deprecated new Buffer() used',
    description: 'Finds new Buffer(...), which is deprecated and can expose uninitialized memory.',
    severity: 'low',
    files: JS,
    pattern: '\\bnew\\s+Buffer\\s*\\(',
    message: 'new Buffer() is deprecated and unsafe',
    fix: 'Use Buffer.from(...) to copy data, or Buffer.alloc(size) for an empty buffer.',
    examples: {
      bad: ["const b = new Buffer('abc');"],
      good: ["const b = Buffer.from('abc');"],
    },
  },
];
