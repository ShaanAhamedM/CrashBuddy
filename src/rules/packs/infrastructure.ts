import type { Rule } from '../rule-types.js';

const YAML = ['.yml', '.yaml'];
const WORKFLOW = 'runs-on\\s*:';
const K8S_WORKLOAD =
  '\\bkind\\s*:\\s*(?:Pod|Deployment|StatefulSet|DaemonSet|Job|CronJob|ReplicaSet)\\b';

/** Rules for GitHub Actions, Terraform, Kubernetes, nginx, SQL scripts and HTML pages. */
export const INFRASTRUCTURE_RULES: readonly Rule[] = [
  // GitHub Actions
  {
    id: 'gha-pull-request-target-checkout',
    area: 'security',
    title: 'Workflow runs code from a pull request with secrets',
    description:
      'Finds pull_request_target workflows that check out the pull request code, which can leak secrets to strangers.',
    severity: 'high',
    files: YAML,
    pattern: 'pull_request_target',
    requiresInFile: 'ref\\s*:\\s*\\$\\{\\{\\s*github\\.(?:event\\.pull_request\\.head|head_ref)',
    message: 'a pull_request_target workflow runs pull request code',
    fix: 'Use the pull_request trigger instead. If you need pull_request_target, never check out or run code from the pull request in the same job.',
    examples: {
      bad: [
        'on:\n  pull_request_target:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}',
      ],
      good: ['on:\n  pull_request_target:\njobs:\n  label:\n    runs-on: ubuntu-latest'],
    },
  },
  {
    id: 'gha-script-injection',
    area: 'security',
    title: 'Workflow script built from text a stranger controls',
    description:
      'Finds ${{ github.event... }} values such as titles and branch names used inside run scripts.',
    severity: 'high',
    files: YAML,
    pattern:
      '\\$\\{\\{\\s*github\\.(?:event\\.(?:issue|pull_request|comment|review|review_comment|discussion|head_commit)\\.[\\w.]*(?:title|body|message|name|label|ref|email)|head_ref)\\s*\\}\\}',
    requiresInFile: WORKFLOW,
    unless: '^\\s*(?!run:)[\\w-]+:\\s.*\\$\\{\\{',
    message: 'a script uses text that a stranger can control',
    fix: 'Pass the value through an environment variable (env: TITLE: ${{ ... }}) and read "$TITLE" in the script.',
    examples: {
      bad: [
        'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${{ github.event.pull_request.title }}"',
        'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo "${{ github.event.issue.body }}"',
      ],
      good: [
        'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "$TITLE"\n        env:\n          TITLE: ${{ github.event.pull_request.title }}',
        'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.head_ref }}',
        "jobs:\n  a:\n    runs-on: ubuntu-latest\n    env:\n      branch_pr: 'origin/${{ github.event.pull_request.head.ref }}'",
      ],
    },
  },
  {
    id: 'gha-write-all-permissions',
    area: 'security',
    title: 'Workflow has write access to everything',
    description: 'Finds permissions: write-all in a GitHub Actions workflow.',
    severity: 'medium',
    files: YAML,
    pattern: 'permissions\\s*:\\s*write-all',
    requiresInFile: WORKFLOW,
    message: 'the workflow can write to everything',
    fix: 'List only the permissions the job needs, for example permissions: { contents: read }.',
    examples: {
      bad: ['permissions: write-all\njobs:\n  a:\n    runs-on: ubuntu-latest'],
      good: ['permissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-latest'],
    },
  },
  {
    id: 'gha-action-on-moving-branch',
    area: 'security',
    title: 'Workflow uses an action that can change under it',
    description:
      'Finds actions pinned to @main or @master, so new code runs in your pipeline unseen.',
    severity: 'low',
    files: YAML,
    pattern: 'uses\\s*:\\s*[\\w.-]+/[\\w.-]+(?:/[\\w./-]+)?@(?:master|main)\\b',
    requiresInFile: WORKFLOW,
    message: 'an action follows a moving branch',
    fix: 'Pin the action to a version tag, or better a full commit id: uses: owner/action@v1.2.3.',
    examples: {
      bad: [
        'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: some/action@master',
      ],
      good: [
        'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4',
      ],
    },
  },

  // Terraform
  {
    id: 'tf-sensitive-port-open-to-world',
    area: 'security',
    title: 'SSH or a database port open to the whole internet',
    description: 'Finds Terraform rules that open SSH, RDP or database ports to 0.0.0.0/0.',
    severity: 'medium',
    files: ['.tf'],
    pattern: 'cidr_blocks\\s*=\\s*\\[\\s*"0\\.0\\.0\\.0/0"',
    requiresInFile: '(?:from_port|to_port)\\s*=\\s*(?:22|3389|3306|5432|1433|6379|27017|9200)\\b',
    message: 'a sensitive port is open to the internet',
    fix: 'Limit the rule to your office or VPN address range, or put the service in a private network.',
    examples: {
      bad: [
        'resource "aws_security_group_rule" "ssh" {\n  from_port = 22\n  cidr_blocks = ["0.0.0.0/0"]\n}',
      ],
      good: [
        'resource "aws_security_group_rule" "web" {\n  from_port = 443\n  cidr_blocks = ["0.0.0.0/0"]\n}',
      ],
    },
  },
  {
    id: 'tf-public-storage-acl',
    area: 'security',
    title: 'Storage bucket readable by everyone',
    description: 'Finds Terraform buckets with a public-read or public-read-write ACL.',
    severity: 'high',
    files: ['.tf'],
    pattern: 'acl\\s*=\\s*"public-read(?:-write)?"',
    message: 'a storage bucket is public',
    fix: 'Use acl = "private" and share files with signed links or a CDN instead.',
    examples: {
      bad: ['  acl = "public-read"'],
      good: ['  acl = "private"'],
    },
  },
  {
    id: 'tf-database-public',
    area: 'security',
    title: 'Database reachable from the internet',
    description: 'Finds publicly_accessible = true on a database.',
    severity: 'high',
    files: ['.tf'],
    pattern: 'publicly_accessible\\s*=\\s*true',
    message: 'a database is reachable from the internet',
    fix: 'Set publicly_accessible = false and reach the database from inside your private network.',
    examples: {
      bad: ['  publicly_accessible = true'],
      good: ['  publicly_accessible = false'],
    },
  },
  {
    id: 'tf-storage-not-encrypted',
    area: 'security',
    title: 'Disk or database storage not encrypted',
    description: 'Finds encrypted = false and storage_encrypted = false in Terraform.',
    severity: 'medium',
    files: ['.tf'],
    pattern: '\\b(?:storage_)?encrypted\\s*=\\s*false',
    message: 'storage is not encrypted',
    fix: 'Set it to true. Encryption at rest costs almost nothing and is often required.',
    examples: {
      bad: ['  storage_encrypted = false', '  encrypted = false'],
      good: ['  encrypted = true'],
    },
  },
  {
    id: 'tf-password-in-code',
    area: 'security',
    title: 'Password written in Terraform code',
    description: 'Finds password = "literal text" in Terraform files.',
    severity: 'high',
    files: ['.tf'],
    pattern: '\\b(?:master_)?password\\s*=\\s*"[^"$]{4,}"',
    message: 'a password is written in the code',
    fix: 'Take it from a variable marked sensitive, or from a secrets manager. Change the password, because it is in your history.',
    examples: {
      bad: ['  password = "hunter2hunter"', '  master_password = "changeme-now"'],
      good: ['  password = var.db_password'],
    },
  },

  // Kubernetes
  {
    id: 'k8s-privileged-container',
    area: 'security',
    title: 'Container runs with full host powers',
    description: 'Finds privileged: true in Kubernetes workloads.',
    severity: 'high',
    files: YAML,
    pattern: 'privileged\\s*:\\s*true',
    requiresInFile: K8S_WORKLOAD,
    message: 'a container is privileged',
    fix: 'Remove privileged: true. Add only the specific capabilities the container needs.',
    examples: {
      bad: [
        'kind: Deployment\nspec:\n  containers:\n    - securityContext:\n        privileged: true',
      ],
      good: [
        'kind: Deployment\nspec:\n  containers:\n    - securityContext:\n        privileged: false',
      ],
    },
  },
  {
    id: 'k8s-runs-as-root',
    area: 'security',
    title: 'Container runs as the root user',
    description: 'Finds runAsUser: 0 and runAsNonRoot: false in Kubernetes workloads.',
    severity: 'medium',
    files: YAML,
    pattern: 'runAsUser\\s*:\\s*0\\b|runAsNonRoot\\s*:\\s*false',
    requiresInFile: K8S_WORKLOAD,
    message: 'a container runs as root',
    fix: 'Set runAsNonRoot: true and a numeric runAsUser such as 10001.',
    examples: {
      bad: ['kind: Pod\nspec:\n  securityContext:\n    runAsUser: 0'],
      good: ['kind: Pod\nspec:\n  securityContext:\n    runAsNonRoot: true'],
    },
  },
  {
    id: 'k8s-host-namespaces',
    area: 'security',
    title: 'Pod shares the host network or processes',
    description: 'Finds hostNetwork, hostPID and hostIPC set to true.',
    severity: 'medium',
    files: YAML,
    pattern: 'host(?:Network|PID|IPC)\\s*:\\s*true',
    requiresInFile: K8S_WORKLOAD,
    message: 'a pod shares the host with the node',
    fix: 'Remove it unless the pod truly needs the node network or processes, such as a network agent.',
    examples: {
      bad: ['kind: Pod\nspec:\n  hostNetwork: true'],
      good: ['kind: Pod\nspec:\n  hostNetwork: false'],
    },
  },
  {
    id: 'k8s-privilege-escalation',
    area: 'security',
    title: 'Container may gain extra privileges',
    description: 'Finds allowPrivilegeEscalation: true in Kubernetes workloads.',
    severity: 'medium',
    files: YAML,
    pattern: 'allowPrivilegeEscalation\\s*:\\s*true',
    requiresInFile: K8S_WORKLOAD,
    message: 'privilege escalation is allowed',
    fix: 'Set allowPrivilegeEscalation: false.',
    examples: {
      bad: [
        'kind: Deployment\nspec:\n  containers:\n    - securityContext:\n        allowPrivilegeEscalation: true',
      ],
      good: [
        'kind: Deployment\nspec:\n  containers:\n    - securityContext:\n        allowPrivilegeEscalation: false',
      ],
    },
  },
  {
    id: 'k8s-image-latest-tag',
    area: 'reliability',
    title: 'Container image uses the :latest tag',
    description:
      'Finds Kubernetes images tagged :latest, so a deploy can pull a different image each time.',
    severity: 'low',
    files: YAML,
    pattern: 'image\\s*:\\s*["\']?[\\w./-]+:latest["\']?',
    requiresInFile: K8S_WORKLOAD,
    message: 'an image uses the :latest tag',
    fix: 'Use a fixed version tag, or better the image digest, so every deploy runs the same thing.',
    examples: {
      bad: ['kind: Deployment\nspec:\n  containers:\n    - image: myapp:latest'],
      good: ['kind: Deployment\nspec:\n  containers:\n    - image: myapp:1.4.2'],
    },
  },

  // nginx
  {
    id: 'nginx-directory-listing',
    area: 'security',
    title: 'nginx shows folder listings',
    description: 'Finds autoindex on, which lets visitors browse your files.',
    severity: 'medium',
    files: ['.conf'],
    pattern: '\\bautoindex\\s+on\\s*;',
    message: 'folder listings are on',
    fix: 'Set autoindex off, or remove the line.',
    examples: {
      bad: ['    autoindex on;'],
      good: ['    autoindex off;'],
    },
  },
  {
    id: 'nginx-old-tls',
    area: 'security',
    title: 'nginx allows old, broken TLS versions',
    description: 'Finds ssl_protocols that allow SSLv3, TLS 1.0 or TLS 1.1.',
    severity: 'medium',
    files: ['.conf'],
    pattern: 'ssl_protocols[^;]*\\b(?:SSLv2|SSLv3|TLSv1(?![.\\d])|TLSv1\\.[01](?!\\d))',
    message: 'old TLS versions are allowed',
    fix: 'Use ssl_protocols TLSv1.2 TLSv1.3;',
    examples: {
      bad: ['ssl_protocols TLSv1 TLSv1.1 TLSv1.2;', 'ssl_protocols SSLv3 TLSv1.2;'],
      good: ['ssl_protocols TLSv1.2 TLSv1.3;'],
    },
  },
  {
    id: 'nginx-version-shown',
    area: 'security',
    title: 'nginx shows its version number',
    description: 'Finds server_tokens on, which tells attackers which version to target.',
    severity: 'low',
    files: ['.conf'],
    pattern: '\\bserver_tokens\\s+on\\s*;',
    message: 'the nginx version is shown',
    fix: 'Set server_tokens off;',
    examples: {
      bad: ['server_tokens on;'],
      good: ['server_tokens off;'],
    },
  },

  // SQL scripts
  {
    id: 'sql-password-in-script',
    area: 'security',
    title: 'Database password written in a SQL script',
    description:
      'Finds CREATE USER, ALTER ROLE and IDENTIFIED BY lines with a password written out.',
    severity: 'high',
    files: ['.sql'],
    flags: 'i',
    pattern:
      '(?:CREATE|ALTER)\\s+(?:USER|ROLE)\\b[^;]*\\bPASSWORD\\s+[\'"][^\'"]+[\'"]|IDENTIFIED\\s+BY\\s+[\'"][^\'"]+[\'"]',
    message: 'a database password is written in the script',
    fix: 'Do not keep passwords in scripts. Set them from a secrets manager at deploy time, and change this one.',
    examples: {
      bad: [
        "CREATE USER app WITH PASSWORD 'hunter2hunter';",
        "GRANT SELECT ON t TO u IDENTIFIED BY 'x1y2z3';",
      ],
      good: ['CREATE USER app;'],
    },
  },
  {
    id: 'sql-grant-all-everywhere',
    area: 'security',
    title: 'A database user is given every right on everything',
    description: 'Finds GRANT ALL PRIVILEGES ON *.*.',
    severity: 'medium',
    files: ['.sql'],
    flags: 'i',
    pattern: 'GRANT\\s+ALL(?:\\s+PRIVILEGES)?\\s+ON\\s+\\*\\.\\*',
    message: 'a user gets every right on every database',
    fix: 'Grant only what the app needs, on its own database: GRANT SELECT, INSERT, UPDATE ON shop.* TO app.',
    examples: {
      bad: ["GRANT ALL PRIVILEGES ON *.* TO 'app'@'%';"],
      good: ["GRANT SELECT, INSERT ON shop.* TO 'app'@'%';"],
    },
  },

  // HTML pages
  {
    id: 'html-script-over-plain-http',
    area: 'security',
    title: 'Page loads a script over plain HTTP',
    description:
      'Finds script tags loaded from http:// addresses, which anyone on the network can change.',
    severity: 'medium',
    files: ['.html', '.htm', '.ejs', '.hbs'],
    pattern: '<script\\b[^>]*\\bsrc\\s*=\\s*["\']http://',
    unless: '//(?:localhost|127\\.|0\\.0\\.0\\.0|\\[::1\\])',
    message: 'a script is loaded over plain HTTP',
    fix: 'Load it over https://, or host the file yourself.',
    examples: {
      bad: ['<script src="http://cdn.example.com/lib.js"></script>'],
      good: [
        '<script src="https://cdn.example.com/lib.js"></script>',
        '<script src="http://localhost:3000/dev.js"></script>',
      ],
    },
  },
  {
    id: 'html-cdn-script-without-integrity',
    area: 'security',
    title: 'Script from a public CDN with no integrity check',
    description:
      'Finds script tags from public CDNs with no integrity attribute, so a hacked CDN could run code on your page.',
    severity: 'low',
    files: ['.html', '.htm', '.ejs', '.hbs'],
    pattern:
      '<script\\b[^>]*\\bsrc\\s*=\\s*["\']https://(?:cdn\\.jsdelivr\\.net|unpkg\\.com|cdnjs\\.cloudflare\\.com|code\\.jquery\\.com|ajax\\.googleapis\\.com|stackpath\\.bootstrapcdn\\.com|maxcdn\\.bootstrapcdn\\.com)/',
    unless: 'integrity\\s*=',
    message: 'a CDN script has no integrity check',
    fix: 'Add integrity="sha384-..." and crossorigin="anonymous" (the CDN shows the hash), or host the file yourself.',
    examples: {
      bad: ['<script src="https://cdn.jsdelivr.net/npm/lib@1/dist/lib.js"></script>'],
      good: [
        '<script src="https://cdn.jsdelivr.net/npm/lib@1/lib.js" integrity="sha384-abc" crossorigin="anonymous"></script>',
      ],
    },
  },
  {
    id: 'html-form-posts-over-plain-http',
    area: 'security',
    title: 'Form sends data over plain HTTP',
    description: 'Finds forms whose action is an http:// address.',
    severity: 'medium',
    files: ['.html', '.htm', '.ejs', '.hbs'],
    pattern: '<form\\b[^>]*\\baction\\s*=\\s*["\']http://',
    unless: '//(?:localhost|127\\.|0\\.0\\.0\\.0|\\[::1\\])',
    message: 'a form sends data over plain HTTP',
    fix: 'Use an https:// address or a relative path.',
    examples: {
      bad: ['<form method="post" action="http://shop.example.com/pay">'],
      good: ['<form method="post" action="https://shop.example.com/pay">', '<form action="/pay">'],
    },
  },
];
