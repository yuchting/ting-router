import { FORMAT_LABELS, PROVIDER_FORMATS, type Protocol } from "../shared/provider-types.ts";
import { Select } from "./ui.tsx";

export function FormatSelect({
  value,
  formats = PROVIDER_FORMATS,
  onChange,
}: {
  value?: Protocol;
  formats?: readonly Protocol[];
  onChange?(next: Protocol): void;
}) {
  return (
    <Select
      label="API format"
      name="format"
      {...(onChange
        ? { value: value ?? formats[0], onChange: (event) => onChange(event.target.value as Protocol) }
        : { defaultValue: value ?? formats[0] })}
    >
      {formats.map((format) => <option key={format} value={format}>{FORMAT_LABELS[format]}</option>)}
    </Select>
  );
}

export function BaseUrlHint({ formats = PROVIDER_FORMATS }: { formats?: readonly Protocol[] }) {
  const [openai, anthropic] = [formats.some((format) => format !== "anthropic-messages"), formats.includes("anthropic-messages")];
  return (
    <p className="text-body-sm text-ink-subtle">
      {openai && <>For the OpenAI formats the URL usually ends in <code>/v1</code>.</>}{openai && anthropic && " "}
      {anthropic && <>For Anthropic Messages leave <code>/v1</code> out.</>}
    </p>
  );
}
