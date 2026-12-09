import type { Rule } from '../rule-types.js';

const RUBY = ['.rb'];
const RUBY_AND_VIEWS = ['.rb', '.erb'];

/** Rules for Ruby and Rails projects. */
export const RUBY_RULES: readonly Rule[] = [
  {
    id: 'rb-eval',
    area: 'security',
    title: 'eval() runs text as code in Ruby',
    description: 'Finds eval calls in Ruby, which run text as code.',
    severity: 'high',
    files: RUBY,
    pattern: '(?<![\\w.])eval\\s*[(\\s]\\s*[\\w"\'#@]',
    message: 'eval runs text as code',
    fix: 'Remove eval. Parse data with JSON.parse and use a lookup table of allowed methods instead of building code from text.',
    examples: {
      bad: ['eval(params[:code])', 'result = eval "1 + #{x}"'],
      good: ['obj.eval(x)', 'evaluate(rule)'],
    },
  },
  {
    id: 'rb-dynamic-call-from-params',
    area: 'security',
    title: 'Method or class chosen by the request',
    description:
      'Finds send, public_send and constantize used on params, which lets a caller run any method.',
    severity: 'high',
    files: RUBY,
    pattern:
      '\\.(?:send|public_send|constantize|safe_constantize)\\b[^\\n]*\\bparams\\[|\\bparams\\[[^\\]]+\\]\\.(?:constantize|safe_constantize|send|public_send)\\b',
    message: 'the request chooses which method or class runs',
    fix: 'Check the value against a short list first: ALLOWED = %w[name email]; raise unless ALLOWED.include?(params[:field]).',
    examples: {
      bad: ['obj.send(params[:method])', 'params[:type].constantize.new'],
      good: ['obj.send(:save)', 'ALLOWED.include?(params[:field])'],
    },
  },
  {
    id: 'rb-shell-command-interpolated',
    area: 'security',
    title: 'Shell command built from variables',
    description:
      'Finds system, exec, spawn and backticks with variables put into the command text.',
    severity: 'high',
    files: RUBY,
    pattern: '(?<![\\w.:])(?:system|exec|spawn)\\s*\\(?\\s*"[^"]*#\\{|`[^`]*#\\{',
    message: 'a shell command is built from variables',
    fix: 'Pass the arguments separately so the shell never reads them: system("ping", host).',
    examples: {
      bad: ['system("ping #{host}")', 'out = `ls #{dir}`'],
      good: ['system("ping", host)', "system('clear')"],
    },
  },
  {
    id: 'rb-sql-interpolated',
    area: 'security',
    title: 'SQL built from variables (SQL injection)',
    description: 'Finds ActiveRecord queries whose SQL text has variables put into it.',
    severity: 'high',
    files: RUBY,
    pattern:
      '\\.(?:where|find_by_sql|order|group|joins|having|select|pluck|exists\\?|execute)\\s*\\(\\s*"[^"]*#\\{',
    message: 'SQL text is built from variables',
    fix: 'Use placeholders: User.where("name = ?", name), or the hash form User.where(name: name).',
    examples: {
      bad: ['User.where("name = \'#{name}\'")', 'Post.order("#{params[:sort]} asc")'],
      good: ['User.where("name = ?", name)', 'User.where(name: name)'],
    },
  },
  {
    id: 'rb-html-safe-or-raw',
    area: 'security',
    title: 'Text marked as safe HTML (XSS)',
    description: 'Finds html_safe and raw, which stop Rails from escaping text.',
    severity: 'low',
    files: RUBY_AND_VIEWS,
    pattern: '\\.html_safe\\b|<%=\\s*raw\\b',
    unless: '["\']\\s*\\.html_safe|sanitize|strip_tags|escape',
    message: 'text is marked as safe HTML',
    fix: 'Remove html_safe and raw so Rails escapes the text, or clean it with sanitize(text) first.',
    examples: {
      bad: ['<%= raw @comment.body %>', 'body = comment.body.html_safe'],
      good: ['<%= @comment.body %>', '"<b>hi</b>".html_safe', '<%= raw sanitize(@comment.body) %>'],
    },
  },
  {
    id: 'rb-csrf-protection-off',
    area: 'security',
    title: 'Rails CSRF protection turned off',
    description:
      'Finds skip_before_action :verify_authenticity_token and null_session forgery protection.',
    severity: 'medium',
    files: RUBY,
    pattern:
      'skip_before_action\\s*:verify_authenticity_token|protect_from_forgery\\s+with:\\s*:null_session|skip_forgery_protection',
    message: 'CSRF protection is turned off',
    fix: 'Keep protect_from_forgery with: :exception. For a JSON API or webhook, check a token or signature instead.',
    examples: {
      bad: [
        'skip_before_action :verify_authenticity_token',
        'protect_from_forgery with: :null_session',
      ],
      good: ['protect_from_forgery with: :exception'],
    },
  },
  {
    id: 'rb-params-permit-all',
    area: 'security',
    title: 'Every request field accepted (mass assignment)',
    description: 'Finds params.permit!, which lets a caller set any attribute, such as admin.',
    severity: 'medium',
    files: RUBY,
    pattern: '\\.permit!',
    message: 'every request field is accepted',
    fix: 'List the allowed fields: params.require(:user).permit(:name, :email).',
    examples: {
      bad: ['User.new(params.permit!)', 'params[:user].permit!'],
      good: ['params.require(:user).permit(:name, :email)'],
    },
  },
  {
    id: 'rb-unsafe-deserialization',
    area: 'security',
    title: 'Data loaded with Marshal or unsafe YAML',
    description: 'Finds Marshal.load and YAML.load, which can run code hidden in the data.',
    severity: 'medium',
    files: RUBY,
    pattern: '\\bMarshal\\.(?:load|restore)\\s*\\(|\\bYAML\\.(?:load|unsafe_load)\\s*\\(',
    unless: '(?<!un)safe_load|permitted_classes',
    message: 'data is loaded in a way that can run code',
    fix: 'Use YAML.safe_load(text) or JSON.parse(text). Never load Marshal data that a user can change.',
    examples: {
      bad: ['obj = Marshal.load(data)', 'cfg = YAML.load(File.read(path))', 'YAML.unsafe_load(x)'],
      good: [
        'cfg = YAML.safe_load(text)',
        'cfg = YAML.safe_load(text, permitted_classes: [Symbol])',
      ],
    },
  },
  {
    id: 'rb-redirect-from-params',
    area: 'security',
    title: 'Redirect to an address taken from the request',
    description: 'Finds redirect_to given a value straight from params.',
    severity: 'medium',
    files: RUBY,
    pattern: '\\bredirect_to\\s*\\(?\\s*params\\[',
    message: 'the redirect address comes from the request',
    fix: 'Redirect only to your own paths, or check the address against a list of allowed destinations first.',
    examples: {
      bad: ['redirect_to params[:url]'],
      good: ['redirect_to root_path'],
    },
  },
  {
    id: 'rb-force-ssl-off',
    area: 'security',
    title: 'Rails production does not force HTTPS',
    description: 'Finds config.force_ssl = false in the production settings.',
    severity: 'medium',
    files: ['config/environments/production.rb'],
    pattern: 'config\\.force_ssl\\s*=\\s*false',
    message: 'production does not force HTTPS',
    fix: 'Set config.force_ssl = true in config/environments/production.rb.',
    examples: {
      bad: ['  config.force_ssl = false'],
      good: ['  config.force_ssl = true'],
    },
  },
  {
    id: 'rb-random-for-secret',
    area: 'security',
    title: 'Weak random numbers used for a secret value',
    description: 'Finds tokens and codes made with rand or Random, which can be guessed.',
    severity: 'medium',
    files: RUBY,
    flags: 'i',
    pattern:
      '(?:token|secret|password|otp|nonce|api_?key)\\w*\\s*=[^#\\n]*(?:\\brand\\s*\\(|(?<!Secure)Random\\.(?:rand|new))',
    message: 'a secret value is made with weak random numbers',
    fix: 'Use SecureRandom.hex(32) or SecureRandom.urlsafe_base64.',
    examples: {
      bad: ['token = rand(36**20).to_s(36)', 'otp = Random.rand(100000)'],
      good: ['token = SecureRandom.hex(20)', 'delay = rand(5)'],
    },
  },
];
