package mapping

// Size is how many bytes of text the row has where it is stored. In memory the rows of a
// resource share what it says; stored, each has all of it.
func (r *SpanRow) Size() int {
	return length(r.Name, r.Service, r.Environment, r.StatusMessage,
		r.GenAISystem, r.GenAIRequestModel, r.GenAIResponseModel, r.FinishReason, r.Prompt, r.Completion,
		r.K8sNamespace, r.K8sPod, r.K8sContainer, r.K8sNode, r.PeerSystem, r.PeerName,
	) + mapSize(r.Attributes) + mapSize(r.ResourceAttributes)
}

// Size is SpanRow.Size for a log record.
func (r *LogRow) Size() int {
	return length(r.SeverityText, r.Body, r.Service, r.Prompt, r.Completion,
		r.K8sNamespace, r.K8sPod, r.K8sContainer,
	) + mapSize(r.Attributes) + mapSize(r.ResourceAttributes)
}

// Size is SpanRow.Size for a metric point.
func (r *MetricRow) Size() int {
	return length(r.Name, r.Unit, r.Service) + 8*(len(r.Bounds)+len(r.BucketCounts)) +
		mapSize(r.Attributes) + mapSize(r.ResourceAttributes)
}

func length(values ...string) (n int) {
	for _, v := range values {
		n += len(v)
	}
	return n
}

func mapSize(m map[string]string) (n int) {
	for k, v := range m {
		n += len(k) + len(v)
	}
	return n
}
