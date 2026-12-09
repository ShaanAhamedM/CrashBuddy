import type { Rule } from '../rule-types.js';

const JAVA = ['.java'];
const GO = ['.go'];
const CSHARP = ['.cs'];

/** Rules for Java (Spring), Go and C# (ASP.NET) projects. */
export const COMPILED_LANGUAGE_RULES: readonly Rule[] = [
  // Java
  {
    id: 'java-sql-concatenated',
    area: 'security',
    title: 'SQL built by joining strings (SQL injection)',
    description: 'Finds JDBC and JPA queries whose SQL text is joined with +.',
    severity: 'high',
    files: JAVA,
    pattern:
      '(?:createStatement|executeQuery|executeUpdate|execute|prepareStatement|createQuery|createNativeQuery)\\s*\\(\\s*"[^"]*"\\s*\\+',
    message: 'SQL text is built by joining strings',
    fix: 'Use placeholders: conn.prepareStatement("SELECT * FROM u WHERE id = ?") and then ps.setLong(1, id).',
    examples: {
      bad: [
        'rs = stmt.executeQuery("SELECT * FROM u WHERE id = " + id);',
        'em.createQuery("from User where name = \'" + name + "\'");',
      ],
      good: ['PreparedStatement ps = conn.prepareStatement("SELECT * FROM u WHERE id = ?");'],
    },
  },
  {
    id: 'java-runtime-exec-concatenated',
    area: 'security',
    title: 'Shell command built by joining strings',
    description: 'Finds Runtime.exec with a command joined from variables.',
    severity: 'high',
    files: JAVA,
    pattern: 'Runtime\\.getRuntime\\(\\)\\.exec\\s*\\(\\s*(?:"[^"]*"\\s*\\+|[\\w.]+\\s*\\+)',
    message: 'a shell command is built by joining strings',
    fix: 'Pass the arguments as an array so they are never read by a shell: exec(new String[] {"ping", host}).',
    examples: {
      bad: ['Runtime.getRuntime().exec("ping " + host);'],
      good: ['Runtime.getRuntime().exec(new String[] {"ping", host});'],
    },
  },
  {
    id: 'java-object-input-stream',
    area: 'security',
    title: 'Java deserialization of untrusted data',
    description: 'Finds new ObjectInputStream(...), which can run code hidden in the data.',
    severity: 'medium',
    files: JAVA,
    pattern: 'new\\s+ObjectInputStream\\s*\\(',
    message: 'ObjectInputStream can run code hidden in the data',
    fix: 'Do not deserialize data from users or the network. Use JSON, or set an ObjectInputFilter that allows only the classes you expect.',
    examples: {
      bad: ['ObjectInputStream in = new ObjectInputStream(socket.getInputStream());'],
      good: ['ObjectOutputStream out = new ObjectOutputStream(os);'],
    },
  },
  {
    id: 'java-weak-hash',
    area: 'security',
    title: 'MD5 or SHA-1 used',
    description: 'Finds MessageDigest set to MD5 or SHA-1, which are broken for security use.',
    severity: 'low',
    files: JAVA,
    pattern: 'MessageDigest\\.getInstance\\s*\\(\\s*"(?:MD5|SHA-?1)"',
    message: 'a broken hash function is used',
    fix: 'Use SHA-256 or better for integrity. For passwords use BCryptPasswordEncoder or Argon2.',
    examples: {
      bad: ['MessageDigest md = MessageDigest.getInstance("MD5");'],
      good: ['MessageDigest md = MessageDigest.getInstance("SHA-256");'],
    },
  },
  {
    id: 'java-cors-any-origin',
    area: 'security',
    title: 'Any website may call this API',
    description: 'Finds CORS settings that allow every origin.',
    severity: 'medium',
    files: JAVA,
    pattern:
      'origins?\\s*=\\s*"\\*"|allowedOrigins?\\s*\\(\\s*"\\*"\\s*\\)|setAllowedOrigins\\s*\\([^)]*"\\*"',
    message: 'every origin is allowed',
    fix: 'List the exact origins you trust, for example origins = "https://app.example.com".',
    examples: {
      bad: [
        '@CrossOrigin(origins = "*")',
        'registry.addMapping("/**").allowedOrigins("*");',
        'config.setAllowedOrigins(List.of("*"));',
      ],
      good: ['@CrossOrigin(origins = "https://app.example.com")'],
    },
  },
  {
    id: 'java-csrf-disabled',
    area: 'security',
    title: 'Spring CSRF protection turned off',
    description: 'Finds Spring Security configuration that disables CSRF protection.',
    severity: 'low',
    files: JAVA,
    pattern:
      '\\.csrf\\s*\\(\\s*\\)\\s*\\.disable\\s*\\(|csrf\\s*\\(\\s*AbstractHttpConfigurer::disable',
    message: 'CSRF protection is turned off',
    fix: 'Keep CSRF protection on for pages that use cookies. Turn it off only for a stateless API that uses tokens in headers.',
    examples: {
      bad: ['http.csrf().disable();', 'http.csrf(AbstractHttpConfigurer::disable);'],
      good: ['http.csrf(Customizer.withDefaults());'],
    },
  },
  {
    id: 'java-trust-all-certificates',
    area: 'security',
    title: 'HTTPS certificate checks turned off',
    description: 'Finds code that accepts every certificate or host name.',
    severity: 'high',
    files: JAVA,
    pattern:
      'ALLOW_ALL_HOSTNAME_VERIFIER|NoopHostnameVerifier|TrustAllStrategy|InsecureTrustManagerFactory|TrustSelfSignedStrategy',
    message: 'every certificate is trusted',
    fix: 'Remove it and use the default certificate checks. For a private certificate authority, add it to a trust store.',
    examples: {
      bad: [
        '.setSSLHostnameVerifier(NoopHostnameVerifier.INSTANCE)',
        'builder.loadTrustMaterial(null, new TrustAllStrategy());',
      ],
      good: ['HttpClient client = HttpClient.newHttpClient();'],
    },
  },
  {
    id: 'java-print-stack-trace',
    area: 'quality',
    title: 'printStackTrace() used instead of logging',
    description:
      'Finds e.printStackTrace(), which writes to the console and skips your log settings.',
    severity: 'low',
    files: JAVA,
    pattern: '\\.printStackTrace\\s*\\(\\s*\\)',
    message: 'printStackTrace() is used instead of a logger',
    fix: 'Log it: log.error("what failed", e).',
    examples: {
      bad: ['e.printStackTrace();'],
      good: ['log.error("save failed", e);'],
    },
  },

  // Go
  {
    id: 'go-tls-skip-verify',
    area: 'security',
    title: 'HTTPS certificate checks turned off',
    description: 'Finds InsecureSkipVerify: true in Go TLS settings.',
    severity: 'high',
    files: GO,
    pattern: 'InsecureSkipVerify\\s*:\\s*true',
    message: 'HTTPS certificates are not checked',
    fix: 'Remove it. For a private certificate authority, set RootCAs to a pool that contains it.',
    examples: {
      bad: ['tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}'],
      good: ['cfg := &tls.Config{MinVersion: tls.VersionTLS12}'],
    },
  },
  {
    id: 'go-sql-sprintf',
    area: 'security',
    title: 'SQL built with Sprintf (SQL injection)',
    description: 'Finds SQL statements built with fmt.Sprintf and values put into the text.',
    severity: 'high',
    files: GO,
    flags: 'i',
    pattern:
      '(?:Sprintf|Fprintf)\\s*\\(\\s*"[^"]*\\b(?:SELECT\\b[^"]*\\bFROM|INSERT\\s+INTO|UPDATE\\s+\\w+\\s+SET|DELETE\\s+FROM)\\b[^"]*%[sv]',
    message: 'SQL text is built with Sprintf',
    fix: 'Pass the values as arguments: db.Query("SELECT * FROM users WHERE id = $1", id).',
    examples: {
      bad: ['q := fmt.Sprintf("SELECT * FROM users WHERE id = %s", id)'],
      good: [
        'rows, err := db.Query("SELECT * FROM users WHERE id = $1", id)',
        'msg := fmt.Sprintf("Failed to update %s", name)',
      ],
    },
  },
  {
    id: 'go-shell-command',
    area: 'security',
    title: 'Command run through a shell',
    description: 'Finds exec.Command("sh", "-c", ...), where the shell reads special characters.',
    severity: 'medium',
    files: GO,
    pattern:
      'exec\\.Command(?:Context)?\\s*\\([^"]*"(?:sh|bash|cmd|powershell)"\\s*,\\s*"(?:-c|/c)"',
    message: 'a command is run through a shell',
    fix: 'Run the program directly with separate arguments: exec.Command("ls", "-la", dir).',
    examples: {
      bad: ['out, err := exec.Command("sh", "-c", cmd).Output()'],
      good: ['out, err := exec.Command("ls", "-la").Output()'],
    },
  },
  {
    id: 'go-server-without-timeouts',
    area: 'reliability',
    title: 'HTTP server started with no timeouts',
    description:
      'Finds http.ListenAndServe, which has no timeouts, so slow clients can hold connections open forever.',
    severity: 'low',
    files: GO,
    pattern: '\\bhttp\\.ListenAndServe(?:TLS)?\\s*\\(',
    message: 'the server has no timeouts',
    fix: 'Create an http.Server with ReadHeaderTimeout, ReadTimeout and WriteTimeout, and call its ListenAndServe.',
    examples: {
      bad: ['log.Fatal(http.ListenAndServe(":8080", nil))'],
      good: ['srv := &http.Server{Addr: ":8080", ReadHeaderTimeout: 5 * time.Second}'],
    },
  },
  {
    id: 'go-http-default-client',
    area: 'reliability',
    title: 'Web request with no timeout',
    description: 'Finds http.Get and http.Post, which use a client that waits forever.',
    severity: 'medium',
    files: GO,
    pattern: '\\bhttp\\.(?:Get|Post|PostForm|Head)\\s*\\(',
    message: 'a web request has no timeout',
    fix: 'Use your own client: client := &http.Client{Timeout: 10 * time.Second}; client.Get(url).',
    examples: {
      bad: ['resp, err := http.Get(url)'],
      good: ['resp, err := client.Get(url)'],
    },
  },
  {
    id: 'go-template-trusts-text',
    area: 'security',
    title: 'Text marked as safe HTML (XSS)',
    description:
      'Finds template.HTML, template.JS and template.URL conversions, which skip escaping.',
    severity: 'medium',
    files: GO,
    pattern: 'template\\.(?:HTML|JS|URL|CSS)\\s*\\(',
    message: 'text is marked as safe and skips escaping',
    fix: 'Pass the plain string to the template so it is escaped. Use template.HTML only for HTML you built yourself.',
    examples: {
      bad: ['data := template.HTML(userInput)'],
      good: ['s := template.HTMLEscapeString(userInput)'],
    },
  },
  {
    id: 'go-file-from-request',
    area: 'security',
    title: 'File path taken from the request (path traversal)',
    description: 'Finds file reads and downloads whose path comes straight from the request.',
    severity: 'high',
    files: GO,
    pattern:
      '(?:os\\.Open|os\\.ReadFile|ioutil\\.ReadFile|http\\.ServeFile)\\s*\\([^)]*r\\.(?:URL\\.Query\\(\\)\\.Get|FormValue|PostFormValue|URL\\.Path)',
    message: 'a file path comes from the request',
    fix: 'Never use request input as a path. Look the file up by id, or clean it with filepath.Base and check it stays inside your folder.',
    examples: {
      bad: [
        'http.ServeFile(w, r, r.URL.Query().Get("file"))',
        'data, err := os.ReadFile(r.FormValue("f"))',
      ],
      good: ['data, err := os.ReadFile("config.json")'],
    },
  },
  {
    id: 'go-weak-hash',
    area: 'security',
    title: 'MD5 or SHA-1 used',
    description: 'Finds the md5 and sha1 packages, which are broken for security use.',
    severity: 'low',
    files: GO,
    pattern: '\\b(?:md5|sha1)\\.(?:New|Sum)\\s*\\(',
    message: 'a broken hash function is used',
    fix: 'Use sha256 or better for integrity. For passwords use bcrypt or argon2 from golang.org/x/crypto.',
    examples: {
      bad: ['sum := md5.Sum(data)', 'h := sha1.New()'],
      good: ['sum := sha256.Sum256(data)'],
    },
  },

  // C#
  {
    id: 'cs-sql-concatenated',
    area: 'security',
    title: 'SQL built from variables (SQL injection)',
    description:
      'Finds SqlCommand and raw Entity Framework queries whose SQL text has variables in it.',
    severity: 'high',
    files: CSHARP,
    pattern:
      'new\\s+(?:Sql|Npgsql|MySql|Oracle)Command\\s*\\(\\s*(?:\\$"|@?"[^"]*"\\s*\\+)|\\.(?:ExecuteSqlRaw|FromSqlRaw|ExecuteSqlCommand|SqlQuery)\\s*\\(\\s*(?:\\$"|"[^"]*"\\s*\\+)',
    message: 'SQL text is built from variables',
    fix: 'Use parameters: new SqlCommand("SELECT * FROM u WHERE id = @id", conn) and then cmd.Parameters.AddWithValue("@id", id), or FromSqlInterpolated.',
    examples: {
      bad: [
        'var cmd = new SqlCommand("SELECT * FROM u WHERE id=" + id, conn);',
        'var cmd = new SqlCommand($"SELECT * FROM u WHERE id={id}", conn);',
        'ctx.Database.ExecuteSqlRaw($"DELETE FROM t WHERE id={id}");',
      ],
      good: ['var cmd = new SqlCommand("SELECT * FROM u WHERE id=@id", conn);'],
    },
  },
  {
    id: 'cs-cors-any-origin',
    area: 'security',
    title: 'Any website may call this API',
    description: 'Finds AllowAnyOrigin() in ASP.NET CORS settings.',
    severity: 'medium',
    files: CSHARP,
    pattern: '\\.AllowAnyOrigin\\s*\\(\\s*\\)',
    message: 'every origin is allowed',
    fix: 'List the origins you trust: builder.WithOrigins("https://app.example.com").',
    examples: {
      bad: ['policy.AllowAnyOrigin().AllowAnyMethod();'],
      good: ['policy.WithOrigins("https://app.example.com");'],
    },
  },
  {
    id: 'cs-certificate-validation-off',
    area: 'security',
    title: 'HTTPS certificate checks turned off',
    description: 'Finds .NET code that accepts every certificate.',
    severity: 'high',
    files: CSHARP,
    pattern:
      'ServerCertificateCustomValidationCallback\\s*=[^;]*(?:true|DangerousAcceptAnyServerCertificateValidator)|ServerCertificateValidationCallback\\s*\\+?=[^;]*true',
    message: 'every certificate is trusted',
    fix: 'Remove it and use the default certificate checks.',
    examples: {
      bad: [
        'handler.ServerCertificateCustomValidationCallback = (m, c, ch, e) => true;',
        'handler.ServerCertificateCustomValidationCallback = HttpClientHandler.DangerousAcceptAnyServerCertificateValidator;',
      ],
      good: ['var handler = new HttpClientHandler();'],
    },
  },
  {
    id: 'cs-validate-input-off',
    area: 'security',
    title: 'ASP.NET request validation turned off',
    description: 'Finds [ValidateInput(false)], which lets script tags through to the action.',
    severity: 'medium',
    files: CSHARP,
    pattern: '\\[ValidateInput\\s*\\(\\s*false\\s*\\)\\]',
    message: 'request validation is turned off',
    fix: 'Remove the attribute and encode output instead of accepting unchecked HTML.',
    examples: {
      bad: ['[ValidateInput(false)]'],
      good: ['[ValidateAntiForgeryToken]'],
    },
  },
  {
    id: 'cs-weak-hash',
    area: 'security',
    title: 'MD5 or SHA-1 used',
    description: 'Finds MD5 and SHA1 classes, which are broken for security use.',
    severity: 'low',
    files: CSHARP,
    pattern: '\\b(?:MD5|SHA1)\\.Create\\s*\\(|MD5CryptoServiceProvider|SHA1CryptoServiceProvider',
    message: 'a broken hash function is used',
    fix: 'Use SHA256 or better for integrity. For passwords use ASP.NET Core Identity or BCrypt.',
    examples: {
      bad: ['using var md5 = MD5.Create();', 'var sha = new SHA1CryptoServiceProvider();'],
      good: ['using var sha = SHA256.Create();'],
    },
  },
  {
    id: 'cs-http-client-per-request',
    area: 'reliability',
    title: 'A new HttpClient created for each request',
    description:
      'Finds HttpClient created inside using, which runs out of network sockets under load.',
    severity: 'medium',
    files: CSHARP,
    pattern:
      'using\\s*\\(\\s*(?:var|HttpClient)\\s+\\w+\\s*=\\s*new\\s+HttpClient\\s*\\(|using\\s+var\\s+\\w+\\s*=\\s*new\\s+HttpClient\\s*\\(',
    message: 'a new HttpClient is created for each use',
    fix: 'Reuse one client: inject IHttpClientFactory, or keep a single static HttpClient.',
    examples: {
      bad: ['using (var client = new HttpClient())', 'using var client = new HttpClient();'],
      good: ['private static readonly HttpClient Client = new HttpClient();'],
    },
  },
];
