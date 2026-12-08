import { describe, expect, test } from 'bun:test'
import {
  artifactKindForPath,
  artifactTitleForPath,
  isArtifactTextPath,
  uploadArtifactFile,
} from '../web/src/artifactFiles'

describe('artifact file helpers', () => {
  test('matches supported text extensions case-insensitively', () => {
    expect(isArtifactTextPath('docs/notes.md')).toBe(true)
    expect(isArtifactTextPath('reports/metrics.CSV')).toBe(true)
    expect(isArtifactTextPath('data.tsv')).toBe(true)
    expect(isArtifactTextPath('config.yaml')).toBe(true)
    expect(isArtifactTextPath('logs/build.log')).toBe(true)
    expect(isArtifactTextPath('src/app.ts')).toBe(false)
    expect(isArtifactTextPath('README')).toBe(false)
    expect(isArtifactTextPath('.gitignore')).toBe(false)
    expect(isArtifactTextPath('notes.md.bak')).toBe(false)
  })

  test('maps CSV and TSV files to tables and other text files to documents', () => {
    expect(artifactKindForPath('metrics.csv')).toBe('table')
    expect(artifactKindForPath('metrics.TSV')).toBe('table')
    expect(artifactKindForPath('notes.md')).toBe('doc')
    expect(artifactKindForPath('config.json')).toBe('doc')
  })

  test('refuses files the data library cannot store before uploading', async () => {
    await expect(
      uploadArtifactFile('prj_test', new File(['console.log(1)'], 'app.ts')),
    ).rejects.toThrow('Only Markdown')
    await expect(
      uploadArtifactFile('prj_test', new File(['  '], 'notes.md')),
    ).rejects.toThrow('The file is empty')
    await expect(
      uploadArtifactFile('prj_test', new File(['a\u0000b'], 'notes.md')),
    ).rejects.toThrow('Not a text file')
  })

  test('builds a readable title from the file name', () => {
    expect(artifactTitleForPath('docs/weekly-research_notes.md')).toBe(
      'weekly research notes',
    )
    expect(artifactTitleForPath('reports/Q1_results.TSV')).toBe('Q1 results')
    expect(artifactTitleForPath('my__notes--final.md')).toBe('my notes final')
    expect(artifactTitleForPath('archive.tar.md')).toBe('archive.tar')
    expect(artifactTitleForPath('README.md')).toBe('README')
    expect(artifactTitleForPath('.gitignore')).toBe('.gitignore')
  })
})
