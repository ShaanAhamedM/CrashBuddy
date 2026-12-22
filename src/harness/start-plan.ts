import { dirname, join } from 'node:path';
import { splitStartCommand, type ProjectConfig } from '../core/project-config.js';
import type { DetectedStack, DiscoveredProject } from '../types/discovery.js';

/** How CrashBuddy will start the project so it can be tested from outside. */
export interface StartPlan {
  /** `process` runs a command; `static` serves the folder with CrashBuddy's own file server. */
  readonly kind: 'process' | 'static';
  /** Where the plan came from. */
  readonly source: 'config' | 'adapter' | 'static';
  /** Short, safe text for the screen. Never contains arguments from the user's own config. */
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  /** Folder to run in, relative to the project root ('' means the root). */
  readonly cwdRel: string;
  /** Extra environment variables (PORT and friends). */
  readonly env: Readonly<Record<string, string>>;
  readonly port: number;
  /** A command to finish before the app starts, such as a production build. */
  readonly prepare?: StepPlan;
  /** What to start instead when `prepare` fails, so the audit still has an app to test. */
  readonly fallback?: { readonly label: string; readonly args: readonly string[] };
}

export interface StepPlan {
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
}

export type StartPlanResult =
  { readonly ok: true; readonly plan: StartPlan } | { readonly ok: false; readonly reason: string };

export interface StartPlanInputs {
  readonly rootDir: string;
  readonly discovery: DiscoveredProject;
  readonly config: ProjectConfig;
  /** The port the app must listen on. */
  readonly port: number;
  readonly platform: NodeJS.Platform;
  /** True when the path (relative to `rootDir`) exists as a file or folder. */
  readonly exists: (relativePath: string) => Promise<boolean>;
  readonly readText: (relativePath: string) => Promise<string | undefined>;
  /** Path to npm's `npm-cli.js`, used on Windows where `npm.cmd` cannot be started directly. */
  readonly npmCliPath?: string;
}

const HOST = '127.0.0.1';

const NODE_STACK_IDS: ReadonlySet<string> = new Set([
  'express',
  'fastify',
  'koa',
  'hono',
  'nestjs',
  'node',
  'nuxt',
  'remix',
  'sveltekit',
  'astro',
  'vite',
  'angular',
  'create-react-app',
]);

/** Dev servers that ignore the PORT variable and need `--port` after `npm run <script> --`. */
const PORT_FLAG_STACKS: Readonly<Record<string, readonly string[]>> = {
  vite: ['--port', '{port}', '--host', HOST, '--strictPort'],
  sveltekit: ['--port', '{port}', '--host', HOST, '--strictPort'],
  astro: ['--port', '{port}', '--host', HOST],
  nuxt: ['--port', '{port}', '--host', HOST],
  angular: ['--port', '{port}', '--host', HOST],
};

const NODE_SCRIPT_ORDER = ['start', 'dev', 'serve'] as const;

/**
 * Front-end tools whose dev server is not what gets deployed. They are tested the way they are
 * deployed (build, then preview) when the project has both scripts, because the dev server shows
 * developer-only pages and serves the whole project folder.
 */
const BUILD_THEN_PREVIEW_STACKS: ReadonlySet<string> = new Set(['vite', 'astro', 'sveltekit', 'nuxt']);

/** Where FastAPI projects usually create their app, most common first. */
const FASTAPI_ENTRY_FILES = [
  'main.py',
  'app/main.py',
  'app.py',
  'api/main.py',
  'src/main.py',
  'backend/main.py',
  'server/main.py',
] as const;

/** `app = FastAPI(` at the start of a line, capturing the variable name. */
const FASTAPI_APP_RE = /^([A-Za-z_]\w*)\s*(?::\s*FastAPI\s*)?=\s*FastAPI\s*\(/m;

const NEEDS_OWN_START =
  'Add a crashbuddy.json next to your project files with a "start" command, for example {"start": "npm run dev"}.';

function fail(reason: string): StartPlanResult {
  return { ok: false, reason };
}

function ok(plan: StartPlan): StartPlanResult {
  return { ok: true, plan };
}

function withPort(args: readonly string[], port: number): string[] {
  return args.map((arg) => arg.replaceAll('{port}', String(port)));
}

function baseEnv(port: number): Record<string, string> {
  return { PORT: String(port), HOST };
}

function folderOf(relativePath: string): string {
  const dir = dirname(relativePath);
  return dir === '.' ? '' : dir.replaceAll('\\', '/');
}

function joinRel(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

function primaryStack(discovery: DiscoveredProject): DetectedStack | undefined {
  return discovery.stacks.find((stack) => stack.id !== 'docker');
}

/** On Windows `npm.cmd` cannot be started without a shell, so run npm's own script with node. */
function npmInvocation(
  inputs: StartPlanInputs,
  args: readonly string[],
): { command: string; args: string[] } | undefined {
  if (inputs.platform !== 'win32') {
    return { command: 'npm', args: [...args] };
  }
  if (inputs.npmCliPath === undefined) {
    return undefined;
  }
  return { command: process.execPath, args: [inputs.npmCliPath, ...args] };
}

async function planFromConfig(inputs: StartPlanInputs, start: string): Promise<StartPlanResult> {
  let parts: string[];
  try {
    parts = splitStartCommand(start);
  } catch (error: unknown) {
    return fail(error instanceof Error ? error.message : 'The start command could not be read.');
  }
  const [program, ...rest] = parts;
  if (program === undefined) {
    return fail('The start command is empty.');
  }
  let command = program;
  let args = withPort(rest, inputs.port);
  if (inputs.platform === 'win32' && /^npx(?:\.cmd)?$/i.test(program)) {
    return fail('On Windows, use "npm run <script>" as the start command instead of npx.');
  }
  if (inputs.platform === 'win32' && /^npm(?:\.cmd)?$/i.test(program)) {
    const npm = npmInvocation(inputs, args);
    if (npm === undefined) {
      return fail(
        'Could not find npm on this machine. Start the app yourself and run CrashBuddy with --url instead.',
      );
    }
    command = npm.command;
    args = npm.args;
  } else if (inputs.platform === 'win32' && /\.(?:cmd|bat)$/i.test(program)) {
    return fail(
      'Windows cannot start .cmd or .bat files directly. Point "start" at an executable, or start the app yourself and use --url.',
    );
  }
  return ok({
    kind: 'process',
    source: 'config',
    label: `start command from crashbuddy.json`,
    command,
    args,
    cwdRel: '',
    env: { ...baseEnv(inputs.port), ...(inputs.config.env ?? {}) },
    port: inputs.port,
  });
}

async function planNode(inputs: StartPlanInputs, stack: DetectedStack): Promise<StartPlanResult> {
  const dir = folderOf(stack.evidenceFile);
  const text = await inputs.readText(stack.evidenceFile);
  let scripts: Record<string, unknown> = {};
  if (text !== undefined) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'object' && parsed !== null && 'scripts' in parsed) {
        const found = (parsed as { scripts: unknown }).scripts;
        if (typeof found === 'object' && found !== null && !Array.isArray(found)) {
          scripts = Object.fromEntries(Object.entries(found));
        }
      }
    } catch {
      return fail(`${stack.evidenceFile} is not valid JSON. ${NEEDS_OWN_START}`);
    }
  }
  const script = NODE_SCRIPT_ORDER.find((name) => typeof scripts[name] === 'string');
  if (script === undefined) {
    return fail(
      `${stack.evidenceFile} has no "start", "dev" or "serve" script. ${NEEDS_OWN_START}`,
    );
  }
  if (!(await inputs.exists(joinRel(dir, 'node_modules')))) {
    return fail(
      'Your packages are not installed yet. Run "npm install" (or your package manager) in the project, then run CrashBuddy again. CrashBuddy never installs packages for you.',
    );
  }

  const flags = PORT_FLAG_STACKS[stack.id];
  const npmArgs = [
    'run',
    script,
    ...(flags !== undefined ? ['--', ...withPort(flags, inputs.port)] : []),
  ];
  const npm = npmInvocation(inputs, npmArgs);
  if (npm === undefined) {
    return fail(
      'Could not find npm on this machine. Start the app yourself and run CrashBuddy with --url instead.',
    );
  }
  const env = baseEnv(inputs.port);
  if (stack.id === 'create-react-app') {
    env['BROWSER'] = 'none';
  }
  if (
    flags !== undefined &&
    BUILD_THEN_PREVIEW_STACKS.has(stack.id) &&
    script === 'dev' &&
    typeof scripts['build'] === 'string' &&
    typeof scripts['preview'] === 'string'
  ) {
    const build = npmInvocation(inputs, ['run', 'build']);
    const preview = npmInvocation(inputs, ['run', 'preview', '--', ...withPort(flags, inputs.port)]);
    if (build !== undefined && preview !== undefined) {
      return ok({
        kind: 'process',
        source: 'adapter',
        label: `${stack.name}: npm run build, then preview`,
        command: preview.command,
        args: preview.args,
        cwdRel: dir,
        env,
        port: inputs.port,
        prepare: { label: 'npm run build', command: build.command, args: build.args },
        fallback: { label: `${stack.name}: npm run dev`, args: npm.args },
      });
    }
  }
  return ok({
    kind: 'process',
    source: 'adapter',
    label: `${stack.name}: npm run ${script}`,
    command: npm.command,
    args: npm.args,
    cwdRel: dir,
    env,
    port: inputs.port,
  });
}

async function pythonExecutable(inputs: StartPlanInputs, dir: string): Promise<string> {
  for (const venv of ['.venv', 'venv']) {
    const relative =
      inputs.platform === 'win32'
        ? joinRel(dir, `${venv}/Scripts/python.exe`)
        : joinRel(dir, `${venv}/bin/python`);
    if (await inputs.exists(relative)) {
      return join(inputs.rootDir, relative);
    }
  }
  return inputs.platform === 'win32' ? 'python' : 'python3';
}

async function planPython(inputs: StartPlanInputs, stack: DetectedStack): Promise<StartPlanResult> {
  const files = new Set(inputs.discovery.projectFiles);
  const dir = folderOf(stack.evidenceFile);
  const python = await pythonExecutable(inputs, dir);
  const make = (label: string, args: string[], env: Record<string, string> = {}): StartPlanResult =>
    ok({
      kind: 'process',
      source: 'adapter',
      label,
      command: python,
      args,
      cwdRel: dir,
      env: { ...baseEnv(inputs.port), PYTHONUNBUFFERED: '1', ...env },
      port: inputs.port,
    });

  if (stack.id === 'django') {
    const manage = [joinRel(dir, 'manage.py'), 'manage.py'].find((candidate) =>
      files.has(candidate),
    );
    if (manage === undefined) {
      return fail(`Django was found but there is no manage.py. ${NEEDS_OWN_START}`);
    }
    const manageDir = folderOf(manage);
    return ok({
      kind: 'process',
      source: 'adapter',
      label: 'Django: runserver',
      command: python,
      args: ['manage.py', 'runserver', `${HOST}:${String(inputs.port)}`, '--noreload'],
      cwdRel: manageDir,
      env: { ...baseEnv(inputs.port), PYTHONUNBUFFERED: '1' },
      port: inputs.port,
    });
  }

  if (stack.id === 'flask') {
    const hasApp = ['app.py', 'wsgi.py'].some((name) => files.has(joinRel(dir, name)));
    if (!hasApp) {
      return fail(`Flask was found but there is no app.py or wsgi.py. ${NEEDS_OWN_START}`);
    }
    return make('Flask: flask run', [
      '-m',
      'flask',
      'run',
      '--host',
      HOST,
      '--port',
      String(inputs.port),
    ]);
  }

  if (stack.id === 'fastapi') {
    for (const name of FASTAPI_ENTRY_FILES) {
      const candidate = joinRel(dir, name);
      if (!files.has(candidate)) {
        continue;
      }
      const source = await inputs.readText(candidate);
      // The app variable is not always called `app`, and its arguments often span several lines.
      const appName = source !== undefined ? FASTAPI_APP_RE.exec(source)?.[1] : undefined;
      if (appName !== undefined) {
        const moduleName = candidate
          .slice(dir === '' ? 0 : dir.length + 1, -'.py'.length)
          .replaceAll('/', '.');
        return make('FastAPI: uvicorn', [
          '-m',
          'uvicorn',
          `${moduleName}:${appName}`,
          '--host',
          HOST,
          '--port',
          String(inputs.port),
        ]);
      }
    }
    return fail(
      `FastAPI was found but none of ${FASTAPI_ENTRY_FILES.join(', ')} creates the app with "app = FastAPI()". ${NEEDS_OWN_START}`,
    );
  }

  return fail(`CrashBuddy does not know how to start a plain Python project. ${NEEDS_OWN_START}`);
}

async function planPhp(inputs: StartPlanInputs, stack: DetectedStack): Promise<StartPlanResult> {
  const dir = folderOf(stack.evidenceFile);
  const files = new Set(inputs.discovery.projectFiles);
  if (stack.id === 'wordpress') {
    return fail(`WordPress needs a database before it can start. ${NEEDS_OWN_START}`);
  }
  if (!(await inputs.exists(joinRel(dir, 'vendor')))) {
    return fail(
      'Your PHP packages are not installed yet. Run "composer install", then run CrashBuddy again.',
    );
  }
  if (stack.id === 'laravel' && files.has(joinRel(dir, 'artisan'))) {
    return ok({
      kind: 'process',
      source: 'adapter',
      label: 'Laravel: artisan serve',
      command: 'php',
      args: ['artisan', 'serve', `--host=${HOST}`, `--port=${String(inputs.port)}`],
      cwdRel: dir,
      env: baseEnv(inputs.port),
      port: inputs.port,
    });
  }
  const docRoot = (await inputs.exists(joinRel(dir, 'public'))) ? 'public' : '.';
  return ok({
    kind: 'process',
    source: 'adapter',
    label: `${stack.name}: php -S`,
    command: 'php',
    args: ['-S', `${HOST}:${String(inputs.port)}`, '-t', docRoot],
    cwdRel: dir,
    env: baseEnv(inputs.port),
    port: inputs.port,
  });
}

async function planOther(inputs: StartPlanInputs, stack: DetectedStack): Promise<StartPlanResult> {
  const dir = folderOf(stack.evidenceFile);
  const files = new Set(inputs.discovery.projectFiles);
  const make = (label: string, command: string, args: string[]): StartPlanResult =>
    ok({
      kind: 'process',
      source: 'adapter',
      label,
      command,
      args,
      cwdRel: dir,
      env: baseEnv(inputs.port),
      port: inputs.port,
    });

  if (stack.id === 'rails' || stack.id === 'sinatra') {
    if (stack.id === 'rails' && files.has(joinRel(dir, 'bin/rails'))) {
      return make('Rails: server', 'ruby', [
        'bin/rails',
        'server',
        '-b',
        HOST,
        '-p',
        String(inputs.port),
      ]);
    }
    return fail(`CrashBuddy cannot start ${stack.name} automatically here. ${NEEDS_OWN_START}`);
  }
  if (stack.id === 'go' || stack.id === 'gin' || stack.id === 'echo' || stack.id === 'fiber') {
    return make(`${stack.name}: go run`, 'go', ['run', '.']);
  }
  if (stack.id === 'aspnet') {
    return make('ASP.NET Core: dotnet run', 'dotnet', [
      'run',
      '--urls',
      `http://${HOST}:${String(inputs.port)}`,
    ]);
  }
  if (stack.id === 'spring-boot') {
    if (inputs.platform === 'win32') {
      return fail(`Windows cannot start the Maven or Gradle wrapper directly. ${NEEDS_OWN_START}`);
    }
    const portArg = `--server.port=${String(inputs.port)}`;
    if (files.has(joinRel(dir, 'mvnw'))) {
      return make('Spring Boot: mvnw spring-boot:run', `./mvnw`, [
        'spring-boot:run',
        `-Dspring-boot.run.arguments=${portArg}`,
      ]);
    }
    if (files.has(joinRel(dir, 'gradlew'))) {
      return make('Spring Boot: gradlew bootRun', `./gradlew`, ['bootRun', `--args=${portArg}`]);
    }
  }
  return fail(`CrashBuddy does not know how to start ${stack.name}. ${NEEDS_OWN_START}`);
}

/**
 * Decides how to start a project: the user's own `start` setting wins, then the adapter for the
 * detected stack, then CrashBuddy's own file server for a plain HTML site. When nothing fits,
 * the reason says what the user can do. Pure apart from the `exists` and `readText` callbacks.
 */
export async function planStart(inputs: StartPlanInputs): Promise<StartPlanResult> {
  if (inputs.config.start !== undefined) {
    return planFromConfig(inputs, inputs.config.start);
  }
  const stack = primaryStack(inputs.discovery);
  if (stack === undefined) {
    return fail(`CrashBuddy could not tell what kind of project this is. ${NEEDS_OWN_START}`);
  }
  if (stack.id === 'static-html') {
    return ok({
      kind: 'static',
      source: 'static',
      label: 'static file server',
      command: '',
      args: [],
      cwdRel: folderOf(stack.evidenceFile),
      env: {},
      port: inputs.port,
    });
  }
  if (NODE_STACK_IDS.has(stack.id)) {
    return planNode(inputs, stack);
  }
  if (stack.language === 'Python') {
    return planPython(inputs, stack);
  }
  if (stack.language === 'PHP') {
    return planPhp(inputs, stack);
  }
  return planOther(inputs, stack);
}
