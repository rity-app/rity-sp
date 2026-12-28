<script lang="ts">
  import { renderMarkdown } from "../markdown.ts";

  let { text, className = "md-body" }: { text: string; className?: string } =
    $props();
  const html = $derived(renderMarkdown(text));
</script>

<div class={className}>{@html html}</div>
