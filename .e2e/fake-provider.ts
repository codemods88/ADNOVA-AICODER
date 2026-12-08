function sse(chunks: unknown[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

const usage = () => ({ usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 }, choices: [] })

function toolCall(id: string, name: string, args: unknown) {
  return sse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    },
    usage(),
  ])
}

Bun.serve({
  port: 4711,
  hostname: '0.0.0.0',
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'fake-instruct' }] })
    if (url.pathname !== '/v1/chat/completions') return new Response('not found', { status: 404 })
    const body = (await req.json()) as { messages?: Array<{ role: string; content?: string }> }
    const messages = body.messages ?? []
    const system = messages.find((m) => m.role === 'system')?.content ?? ''
    const toolMessages = messages.filter((m) => m.role === 'tool')

    if (system.includes('Manager Agent')) {
      return sse([
        {
          choices: [
            {
              delta: {
                content: JSON.stringify({
                  summary: 'Create the two artifacts',
                  subtasks: [
                    {
                      role: 'coding',
                      title: 'Write the artifacts',
                      instructions: 'Save a Markdown document and a CSV table using create_artifact.',
                      parallel: false,
                    },
                  ],
                }),
              },
            },
          ],
        },
        usage(),
      ])
    }

    if (toolMessages.length === 0) {
      return toolCall('call_doc', 'create_artifact', {
        title: 'Release notes',
        kind: 'doc',
        content:
          '# Release 1.2\n\n**Highlights** this week:\n\n- Faster previews\n- `apply_patch` tool for targeted edits\n\n## Notes\n\nSee the table artifact for timings.',
      })
    }
    if (toolMessages.length === 1) {
      return toolCall('call_table', 'create_artifact', {
        title: 'Timings',
        kind: 'table',
        content: 'task,seconds\nbuild,42\ntest,13\npreview start,"2,5"',
      })
    }
    return sse([
      { choices: [{ delta: { content: 'Saved the release notes document and the timings table.' } }] },
      usage(),
    ])
  },
})

console.log('fake provider on 4711')
