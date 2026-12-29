# Masks credentials in every string of an event, whatever field it is in. The
# formats are those of app/server/src/platform/redact.ts: change them together.
# test/fixtures/secrets.json holds samples that both must mask.
START = '(?<![A-Za-z0-9_-])'.freeze
FORMATS = {
  "private-key" => /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|\z)/m,
  "observe-ai-token" => /#{START}oai_[a-z0-9]{12}_[A-Za-z0-9_-]{43}/,
  "anthropic-key" => /#{START}sk-ant-[A-Za-z0-9_-]{16,}/,
  "api-key" => /#{START}sk-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}/,
  "github-token" => /#{START}(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/,
  "gitlab-token" => /#{START}glpat-[A-Za-z0-9_-]{20,}/,
  "slack-token" => /#{START}xox[abeoprs]-[A-Za-z0-9-]{10,}/,
  "slack-webhook" => %r{hooks\.slack\.com/(?:services|workflows)/\K[A-Za-z0-9/_-]{20,}},
  "aws-key-id" => /#{START}(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])/,
  "google-key" => /#{START}AIza[0-9A-Za-z_-]{35}/,
  "google-token" => /#{START}ya29\.[0-9A-Za-z_-]{20,}/,
  "npm-token" => /#{START}npm_[A-Za-z0-9]{36}/,
  "pypi-token" => /#{START}pypi-[A-Za-z0-9_-]{50,}/,
  "hugging-face-token" => /#{START}hf_[A-Za-z0-9]{30,}/,
  "stripe-key" => /#{START}[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  "jwt" => /#{START}eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
}.freeze
AUTH_HEADER = %r{\b((?:bearer|basic)\s{1,4})(?!\[redacted:)[A-Za-z0-9._~+/=-]{16,}}i
URL_PASSWORD = %r{(://[^\s:/@"'<>\\]{0,200}:)[^\s@/"'<>\\]{1,500}(?=@)}
ASSIGNMENT = /((?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)s?[A-Za-z0-9_]{0,20}["'\\]{0,4}\s{0,4}[:=]\s{0,4})(["'\\]{0,4})([^\s"'\\,;(){}<>\[\]]{8,})/i
SECRET_NAME = /(?:^|_)(?:password|passwd|passphrase|secret|token|api_?key|access_?key|private_?key|client_?secret|credentials?|authorization|cookie)$/

def register(_params); end

def secret_name?(name)
  SECRET_NAME.match?(name.gsub(/([a-z0-9])([A-Z])/, '\1_\2').tr("-.", "__").downcase)
end

def secret_value?(key, quote, value)
  return false if value.start_with?("[redacted:") || value.match?(/\A(?:process\.env|os\.environ|\$|%|\*+\z)/)
  return false if value.match?(/\A[0-9.]+\z/) && key.match?(/tokens?/i)
  key.match?(/\A[A-Z0-9_]+["'\\]*\s*[:=]\s*\z/) || !quote.empty? || value.match?(/[0-9]/)
end

def redact_text(text)
  return text if text.length < 8
  text = text.dup.force_encoding("UTF-8").scrub
  FORMATS.each { |kind, rx| text = text.gsub(rx, "[redacted:#{kind}]") }
  text = text.gsub(AUTH_HEADER, '\1[redacted:credential]').gsub(URL_PASSWORD, '\1[redacted:password]')
  text.gsub(ASSIGNMENT) do |all|
    key, quote, value = $1, $2, $3
    secret_value?(key, quote, value) ? "#{key}#{quote}[redacted:secret]" : all
  end
end

def redact_value(value, secret)
  case value
  when String then secret && !value.empty? ? "[redacted:secret]" : redact_text(value)
  when Array then value.map { |v| redact_value(v, secret) }
  when Hash
    value.each_with_object({}) { |(k, v), out| out[redact_text(k.to_s)] = redact_value(v, secret || secret_name?(k.to_s)) }
  else value
  end
end

def filter(event)
  event.to_hash.each do |name, value|
    next if name.start_with?("@") || name == "tags"
    event.set("[#{name}]", redact_value(value, secret_name?(name)))
  end
  [event]
end
