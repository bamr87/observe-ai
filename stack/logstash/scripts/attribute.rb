# Whose log this is: container labels `<LABEL_PREFIX>.{project,repo,stack,tenant}`
# become observe.*. The tenant names the data stream, so it is always a slug.
FIELDS = %w[project repo stack tenant].freeze

def register(_params)
  # Filebeat writes a label's dots as underscores.
  @prefix = ENV.fetch("LABEL_PREFIX", "ai.observe").tr(".", "_")
end

def filter(event)
  labels = event.get("[container][labels]") || event.get("[docker][container][labels]")
  if labels.is_a?(Hash)
    FIELDS.each do |field|
      value = labels["#{@prefix}_#{field}"]
      event.set("[observe][#{field}]", value) if value
    end
    event.remove("[container][labels]")
    event.remove("docker")
  end
  tenant = event.get("[observe][tenant]").to_s
  event.set("[observe][tenant]", "default") unless tenant.match?(/\A[a-z0-9][a-z0-9-]{0,62}\z/)
  [event]
end
