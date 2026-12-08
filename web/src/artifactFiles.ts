import { api } from './api'

export const MAX_ARTIFACT_CHARS = 200_000

const ARTIFACT_TEXT_EXTENSIONS = new Set([
  'md',
  'markdown',
  'txt',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'log',
])

export function isArtifactTextPath(path: string): boolean {
  const extension = path.split('.').pop()?.toLowerCase()
  return extension ? ARTIFACT_TEXT_EXTENSIONS.has(extension) : false
}

export function artifactKindForPath(path: string): 'doc' | 'table' {
  const extension = path.split('.').pop()?.toLowerCase()
  return extension === 'csv' || extension === 'tsv' ? 'table' : 'doc'
}

export function artifactTitleForPath(path: string): string {
  const name = path.split('/').pop() ?? path
  return name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || name
}

export interface UploadedArtifact {
  id: string
  title: string
  kind: 'doc' | 'table'
}

/**
 * Validates one picked file and stores it in the project's data library.
 * Shared by the chat composer and the Artifacts panel so both report the same
 * limits and errors.
 */
export async function uploadArtifactFile(
  projectId: string,
  file: File,
): Promise<UploadedArtifact> {
  if (!isArtifactTextPath(file.name)) {
    throw new Error('Only Markdown, text, CSV, JSON, YAML or log files can be added')
  }
  const content = await file.text()
  if (content.includes('\u0000')) throw new Error('Not a text file')
  if (!content.trim()) throw new Error('The file is empty')
  if (content.length > MAX_ARTIFACT_CHARS) throw new Error('Content is limited to 200 KB')
  const data = await api<{ artifact: UploadedArtifact }>(`/api/projects/${projectId}/artifacts`, {
    method: 'POST',
    body: {
      title: artifactTitleForPath(file.name),
      kind: artifactKindForPath(file.name),
      content,
    },
  })
  return data.artifact
}
