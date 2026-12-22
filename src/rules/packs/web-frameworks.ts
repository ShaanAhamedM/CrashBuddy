import type { Rule } from '../rule-types.js';

const JS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'];

/**
 * Rules for common web frameworks and hosted back ends: Express, Next.js, Vite, and Firebase.
 * Each one looks for an unsafe shape, not a word, so it stays quiet on correct code.
 */
export const WEB_FRAMEWORK_RULES: readonly Rule[] = [
  {
    id: 'js-secret-in-public-env-var',
    area: 'security',
    title: 'A secret is named as a public browser variable',
    description:
      'Finds variables such as NEXT_PUBLIC_..._SECRET or VITE_..._SERVICE_ROLE. Frameworks copy every variable with a public prefix into the browser bundle, where anyone can read it.',
    severity: 'high',
    files: JS,
    pattern:
      '\\b(?:NEXT_PUBLIC|NUXT_PUBLIC|VITE|REACT_APP|GATSBY|EXPO_PUBLIC|PUBLIC)_[A-Z0-9_]*(?:SECRET|PRIVATE_KEY|PASSWORD|SERVICE_ROLE)',
    message: 'a secret uses a public variable prefix, so it ships to the browser',
    fix: 'Rename it without the public prefix, read it only in server code, and rotate it, because it may already be in a built bundle.',
    examples: {
      bad: [
        'const key = process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY;',
        'const s = import.meta.env.VITE_STRIPE_SECRET_KEY;',
        'apiKey: process.env.REACT_APP_PAYMENT_PASSWORD,',
      ],
      good: [
        'const key = process.env.SUPABASE_SERVICE_ROLE_KEY;',
        'const pk = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;',
        'const url = import.meta.env.VITE_API_URL;',
        'const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;',
      ],
    },
  },
  {
    id: 'js-error-stack-sent-to-client',
    area: 'security',
    title: 'Error stack trace is sent to the user',
    description:
      'Finds res.send or res.json calls that include err.stack, which shows file paths and code to anyone who can trigger an error.',
    severity: 'medium',
    files: JS,
    pattern:
      '\\bres(?:ponse)?\\s*\\.\\s*(?:status\\s*\\([^)]*\\)\\s*\\.\\s*)?(?:send|json|end|write)\\s*\\(\\s*(?:\\{[^}]*)?\\b(?:err|error|e|ex)\\.stack\\b',
    message: 'a stack trace is sent to the client',
    fix: 'Log the stack on the server and send the user a short message such as "Something went wrong".',
    examples: {
      bad: [
        'res.status(500).send(err.stack);',
        'res.status(500).json({ message: err.message, stack: err.stack });',
        '  response.send(error.stack)',
      ],
      good: [
        'logger.error(err.stack);',
        "res.status(500).send('Something went wrong');",
        'res.send(stackOverflowLink);',
        'console.error(err.stack); res.sendStatus(500);',
      ],
    },
  },
  {
    id: 'js-session-secret-in-code',
    area: 'security',
    title: 'Session secret is written in the code',
    description:
      'Finds session({ secret: "..." }) with a fixed text. Anyone who reads the code can forge login cookies.',
    severity: 'high',
    files: JS,
    pattern: '\\bsession\\s*\\(\\s*\\{[^}\\n]*\\bsecret\\s*:\\s*[\'"`][^\'"`]+[\'"`]',
    unless: 'process\\.env|import\\.meta\\.env|config\\.|getenv',
    message: 'the session secret is a fixed text in the code',
    fix: 'Read the secret from an environment variable, use a long random value, and change it now, because everyone who saw the code knows it.',
    examples: {
      bad: [
        "app.use(session({ secret: 'keyboard cat', resave: false }));",
        'app.use(session({ name: "sid", secret: "change-me" }));',
      ],
      good: [
        'app.use(session({ secret: process.env.SESSION_SECRET, resave: false }));',
        'app.use(session({ secret: config.sessionSecret }));',
        'const session = createSession({ name: "sid" });',
      ],
    },
  },
  {
    id: 'next-config-ignores-build-errors',
    area: 'quality',
    title: 'Next.js build ignores type or lint errors',
    description:
      'Finds ignoreBuildErrors or ignoreDuringBuilds set to true, which lets a build with real errors ship.',
    severity: 'medium',
    files: ['next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts'],
    pattern: '\\b(?:ignoreBuildErrors|ignoreDuringBuilds)\\s*:\\s*true\\b',
    message: 'the build is told to ignore errors',
    fix: 'Set it to false and fix the errors it was hiding. Type and lint errors often point at real bugs.',
    examples: {
      bad: ['typescript: { ignoreBuildErrors: true },', '  eslint: { ignoreDuringBuilds: true },'],
      good: ['typescript: { ignoreBuildErrors: false },', 'const ignoreBuildErrors = flag;'],
    },
  },
  {
    id: 'firebase-rules-open-to-everyone',
    area: 'security',
    title: 'Firebase rules let anyone read or write',
    description:
      'Finds Firestore or Storage rules with "allow ...: if true" or an "allow" with no condition, which open that data to the whole internet.',
    severity: 'critical',
    files: ['.rules'],
    pattern: '\\ballow\\s+[\\w\\s,]+(?::\\s*if\\s+true\\s*)?;',
    message: 'anyone on the internet can use this data',
    fix: 'Require a signed-in user, for example "allow read, write: if request.auth != null;", and limit each user to their own documents.',
    examples: {
      bad: ['    allow read, write: if true;', 'allow write: if true;', '      allow read, write;'],
      good: [
        'allow read, write: if request.auth != null;',
        'allow read: if request.auth.uid == userId;',
        'allow create: if request.auth != null && true == isValid();',
      ],
    },
  },
  {
    id: 'firebase-test-mode-rules',
    area: 'security',
    title: 'Firebase is still in test mode',
    description:
      'Finds the "test mode" rules Firebase writes for a new project, which let anyone read and write everything until a date, then lock everyone out.',
    severity: 'high',
    files: ['.rules'],
    pattern: '\\ballow\\s+[\\w\\s,]+:\\s*if\\s+request\\.time\\s*<\\s*timestamp\\.date\\s*\\(',
    message: 'test mode rules let anyone read and write until a date, then the app stops working',
    fix: 'Replace the test mode rule with real rules, for example "allow read, write: if request.auth != null && request.auth.uid == userId;".',
    examples: {
      bad: ['      allow read, write: if request.time < timestamp.date(2025, 8, 1);'],
      good: [
        'allow read, write: if request.auth != null;',
        'allow read: if resource.data.publishAt < request.time;',
      ],
    },
  },
  {
    id: 'firebase-realtime-database-open',
    area: 'security',
    title: 'Realtime Database rules are open to everyone',
    description:
      'Finds ".read": true or ".write": true in database rules, which open the whole database to the internet.',
    severity: 'critical',
    files: ['database.rules.json'],
    pattern: '"\\.(?:read|write)"\\s*:\\s*(?:true|"true")',
    message: 'anyone on the internet can use this data',
    fix: 'Require a signed-in user, for example ".read": "auth != null", and limit each user to their own data.',
    examples: {
      bad: ['    ".read": true,', '".write": "true"'],
      good: ['".read": "auth != null",', '".write": "auth.uid === $uid"', '".indexOn": ["name"]'],
    },
  },
];
