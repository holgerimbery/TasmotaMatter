{{- define "tasmotamatter.name" -}}
{{- printf "%s-tasmotamatter" .Release.Name | trunc 54 | trimSuffix "-" -}}
{{- end -}}
{{- define "tasmotamatter.selector" -}}
app.kubernetes.io/name: tasmotamatter
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
