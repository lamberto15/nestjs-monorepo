import { Button, buttonVariants } from '@nestjs-monorepo/ui/components/button';
import { Field, FieldLabel } from '@nestjs-monorepo/ui/components/field';
import {
  FileUpload,
  FileUploadDropzone,
  FileUploadItem,
  FileUploadItemDelete,
  FileUploadItemMetadata,
  FileUploadItemPreview,
  FileUploadList,
  FileUploadTrigger,
} from '@nestjs-monorepo/ui/components/file-upload';
import { Progress } from '@nestjs-monorepo/ui/components/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@nestjs-monorepo/ui/components/select';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import { Switch } from '@nestjs-monorepo/ui/components/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@nestjs-monorepo/ui/components/table';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { DownloadIcon, UploadIcon, XIcon } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { EmptyState } from '@/components/empty-state';
import { Page, PageHeader } from '@/components/page-header';
import { formatSize } from '@/lib/format-size';
import {
  catalogQuery,
  type ChildDelimiter,
  type ChildImportMode,
  type ImportMapping,
  startImport,
  templateUrl,
  type TransferFormat,
} from './api';
import { ColumnMapping } from './column-mapping';
import { decodeText, parseCsv } from './csv';
import { TransferStatus } from './transfer-status';

/**
 * Import into a subject: the columns it takes (and a template to fill), the
 * file, optionally a check without writing (`dryRun`), then the job's
 * progress and the refused rows. The API reads columns by their header name;
 * a CSV's or JSON file's headers can be mapped to the columns first (and the
 * mapping saved for the next file).
 */
export function ImportPage(props: { name?: string }) {
  const { t, i18n } = useTranslation('transfer');
  const catalog = useQuery({ ...catalogQuery, meta: { errorToast: false } });
  const [chosen, setChosen] = useState(props.name);
  const [files, setFiles] = useState<File[]>([]);
  const [fileHeaders, setFileHeaders] = useState<string[]>([]);
  const [samples, setSamples] = useState<string[]>([]);
  const [mapping, setMapping] = useState<ImportMapping>({});
  const [dryRun, setDryRun] = useState(true);
  // The person's choice, kept for the next file too: back at "insert only",
  // that file would add a copy of each record they meant to update.
  const [chosenMatch, setChosenMatch] = useState<string>();
  const [childMode, setChildMode] = useState<ChildImportMode>('merge');
  const [childDelimiter, setChildDelimiter] = useState<ChildDelimiter | ''>('');
  const [percent, setPercent] = useState<number>();
  const [jobId, setJobId] = useState<string>();
  // A refused upload (415, 413, 403) is a toast: the global handler's.
  const upload = useMutation({
    mutationFn: (input: {
      name: string;
      file: File;
      dryRun: boolean;
      matchOn?: string;
      childMode?: ChildImportMode;
      childDelimiter?: ChildDelimiter;
      mapping?: ImportMapping;
    }) => startImport(input, setPercent),
    onMutate: () => setPercent(0),
    onSettled: () => setPercent(undefined),
    onSuccess: (started, input) => {
      setJobId(started.id);
      // A dry run keeps the file: the real import of it usually follows.
      if (!input.dryRun) {
        setFiles([]);
        setFileHeaders([]);
        setSamples([]);
        setMapping({});
        setChildMode('merge');
        setChildDelimiter('');
      }
    },
  });

  if (catalog.isPending) return <Skeleton className="h-40 w-full" aria-busy />;
  if (catalog.isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {t('status.error')}
      </p>
    );
  }
  const imports = catalog.data.imports;
  // The server's catalog is authoritative: operators and tenant admins can
  // change both limits without rebuilding the web app.
  const importLimits = catalog.data.importLimits;
  const { maxBytes, maxRows } = importLimits;
  const importer = imports.find((i) => i.name === (chosen ?? imports[0]?.name));
  const matchKeys = importer?.matchKeys ?? [];
  const keysInFile = matchKeys.filter((key) => fileHeaders.includes(key));
  const matchOn =
    chosenMatch ?? (keysInFile.length === 1 ? keysInFile[0]! : '');
  const file = files[0];
  // The headers as the server will read them, the mapping applied.
  const mappedHeaders = fileHeaders.flatMap((header) =>
    Object.hasOwn(mapping, header)
      ? mapping[header] === null
        ? []
        : [mapping[header]!]
      : [header],
  );
  const childList = importer?.children ?? [];
  const hasChildSupport = childList.length > 0;
  const childPrefixSet = new Set(childList.map((child) => child.prefix));
  const fieldsByMappedPrefix = new Map<string, Set<string>>();
  for (const target of mappedHeaders) {
    const base = target.replace(/ \([^()]+\)$/, '');
    const dot = base.indexOf('.');
    if (dot <= 0) continue;
    const prefix = base.slice(0, dot);
    if (!childPrefixSet.has(prefix)) continue;
    const set = fieldsByMappedPrefix.get(prefix) ?? new Set<string>();
    set.add(base.slice(dot + 1));
    fieldsByMappedPrefix.set(prefix, set);
  }
  const hasMappedChildren = fieldsByMappedPrefix.size > 0;
  const hasSingleFieldChild = [...fieldsByMappedPrefix.values()].some(
    (fields) => fields.size === 1 && !fields.has('id'),
  );
  const showChildMode =
    Boolean(matchOn) &&
    hasChildSupport &&
    (fileHeaders.length === 0 || hasMappedChildren);
  const showChildDelimiter =
    Boolean(file) &&
    hasChildSupport &&
    (fileHeaders.length === 0 || hasSingleFieldChild);

  const start = () => {
    if (importer && file)
      upload.mutate({
        name: importer.name,
        file,
        dryRun,
        matchOn: matchOn || undefined,
        ...(showChildMode && { childMode }),
        ...(showChildDelimiter && childDelimiter && { childDelimiter }),
        mapping,
      });
  };

  return (
    <Page width="narrow">
      <PageHeader
        title={t('import.title')}
        description={importer ? t('import.description') : undefined}
      />
      {!importer ? (
        <EmptyState title={t('import.nothing')} />
      ) : (
        <>
          <Field>
            <FieldLabel htmlFor="import-subject">
              {t('import.subject')}
            </FieldLabel>
            <Select
              items={imports.map((i) => ({ value: i.name, label: i.name }))}
              value={importer.name}
              onValueChange={(value) => {
                setChosen(value ?? undefined);
                setMapping({});
                setChosenMatch(undefined);
                setChildMode('merge');
                setChildDelimiter('');
                setJobId(undefined);
              }}
            >
              <SelectTrigger id="import-subject" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {imports.map((i) => (
                  <SelectItem key={i.name} value={i.name}>
                    {i.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          {matchKeys.length > 0 && (
            <Field>
              <FieldLabel htmlFor="import-match-on">
                {t('import.matchOn')}
              </FieldLabel>
              <Select
                value={matchOn || '__insert'}
                onValueChange={(value) =>
                  setChosenMatch(value === '__insert' ? '' : (value ?? ''))
                }
              >
                <SelectTrigger id="import-match-on" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__insert">
                    {t('import.insertOnly')}
                  </SelectItem>
                  {matchKeys.map((key) => (
                    <SelectItem key={key} value={key}>
                      {t('import.updateMatching', { key })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}

          {showChildMode && (
            <Field>
              <FieldLabel htmlFor="import-child-mode">
                {t('import.childMode')}
              </FieldLabel>
              <Select
                items={[
                  { value: 'merge', label: t('import.childModeMerge') },
                  { value: 'replace', label: t('import.childModeReplace') },
                ]}
                value={childMode}
                onValueChange={(value) =>
                  setChildMode((value ?? 'merge') as ChildImportMode)
                }
              >
                <SelectTrigger id="import-child-mode" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="merge">
                    {t('import.childModeMerge')}
                  </SelectItem>
                  <SelectItem value="replace">
                    {t('import.childModeReplace')}
                  </SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {t('import.childModeHint')}
              </p>
            </Field>
          )}

          <div className="overflow-hidden rounded-md border">
            <Table aria-label={t('import.columns')}>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('import.column')}</TableHead>
                  <TableHead>{t('import.type')}</TableHead>
                  <TableHead>{t('import.required')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {importer.columns.map((column) => (
                  <TableRow key={column.name}>
                    <TableCell className="font-medium">{column.name}</TableCell>
                    <TableCell>{column.type}</TableCell>
                    <TableCell>
                      {column.required ? t('import.yes') : t('import.no')}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>{t('import.template')}</span>
            {(['csv', 'xlsx'] as TransferFormat[])
              .filter((f) => importer.formats.includes(f))
              .map((format) => (
                <a
                  key={format}
                  href={templateUrl(importer.name, format)}
                  download
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                >
                  <DownloadIcon />
                  {t(`formats.${format}`)}
                </a>
              ))}
          </div>

          <FileUpload
            value={files}
            onValueChange={(next) => {
              const selected = next.slice(-1);
              setFiles(selected);
              setFileHeaders([]);
              setSamples([]);
              setMapping({});
              setChildMode('merge');
              setChildDelimiter('');
              setJobId(undefined);
              const chosenFile = selected[0];
              if (chosenFile) {
                void fileProfile(chosenFile).then(({ headers, sample }) => {
                  setFileHeaders(headers);
                  setSamples(sample);
                });
              }
            }}
            maxFiles={1}
            maxSize={maxBytes}
            accept=".csv,.json,.xlsx"
            onFileReject={(rejected, message) =>
              toast.error(
                t('import.rejected', {
                  name: rejected.name,
                  reason:
                    message === 'File too large'
                      ? t('import.tooLarge', {
                          max: formatSize(maxBytes, i18n.language),
                        })
                      : message,
                }),
              )
            }
          >
            <FileUploadDropzone>
              <div className="flex flex-col items-center gap-1 text-center">
                <UploadIcon className="size-6 text-muted-foreground" />
                <p className="text-sm font-medium">{t('import.drop')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('import.limit', {
                    max: formatSize(maxBytes, i18n.language),
                  })}
                </p>
              </div>
              <FileUploadTrigger
                render={<Button variant="outline" size="sm" type="button" />}
                // A touch screen has nothing to drag: the button comes first, thumb-sized.
                className="pointer-coarse:order-first pointer-coarse:h-11 pointer-coarse:w-full"
              >
                {t('import.choose')}
              </FileUploadTrigger>
            </FileUploadDropzone>
            <FileUploadList>
              {files.map((f) => (
                <FileUploadItem key={`${f.name}-${f.size}`} value={f}>
                  <FileUploadItemPreview />
                  <FileUploadItemMetadata />
                  <FileUploadItemDelete
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        type="button"
                        aria-label={t('import.remove')}
                      />
                    }
                  >
                    <XIcon />
                  </FileUploadItemDelete>
                </FileUploadItem>
              ))}
            </FileUploadList>
          </FileUpload>
          {file && fileHeaders.length > 0 && (
            <ColumnMapping
              importer={importer.name}
              columns={importer.columns.map((column) => column.name)}
              childPrefixes={importer.children}
              headers={fileHeaders}
              samples={samples}
              mapping={mapping}
              onChange={setMapping}
            />
          )}
          {showChildDelimiter && (
            <Field>
              <FieldLabel htmlFor="import-child-delimiter">
                {t('import.childDelimiter')}
              </FieldLabel>
              <Select
                items={[
                  { value: '__none', label: t('import.delimiterNone') },
                  { value: ',', label: t('import.delimiterComma') },
                  { value: ';', label: t('import.delimiterSemicolon') },
                  { value: '|', label: t('import.delimiterPipe') },
                ]}
                value={childDelimiter || '__none'}
                onValueChange={(value) =>
                  setChildDelimiter(
                    value === '__none' ? '' : ((value ?? '') as ChildDelimiter),
                  )
                }
              >
                <SelectTrigger id="import-child-delimiter" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none">
                    {t('import.delimiterNone')}
                  </SelectItem>
                  <SelectItem value=",">
                    {t('import.delimiterComma')}
                  </SelectItem>
                  <SelectItem value=";">
                    {t('import.delimiterSemicolon')}
                  </SelectItem>
                  <SelectItem value="|">{t('import.delimiterPipe')}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {t('import.childDelimiterHint')}
              </p>
            </Field>
          )}
          {file && fileHeaders.length > 0 && (
            <p role="status" className="-mt-3 text-xs text-muted-foreground">
              {t('import.profile', {
                matched: importer.columns.filter((column) =>
                  mappedHeaders.includes(column.name),
                ).length,
                expected: importer.columns.length,
                missing:
                  importer.columns
                    .filter((column) => !mappedHeaders.includes(column.name))
                    .map((column) => column.name)
                    .join(', ') || t('import.noneMissing'),
              })}
            </p>
          )}
          {maxRows !== undefined && (
            <p className="-mt-3 text-xs text-muted-foreground">
              {t('import.rowLimit', { count: maxRows })}
            </p>
          )}

          <div className="flex items-center gap-2">
            <Switch
              id="import-dry-run"
              checked={dryRun}
              onCheckedChange={setDryRun}
            />
            <label htmlFor="import-dry-run" className="text-sm">
              {t('import.dryRun')}
            </label>
          </div>
          <p className="-mt-2 text-xs text-muted-foreground">
            {dryRun ? t('import.dryRunHint') : t('import.writeHint')}
          </p>

          <div className="flex items-center gap-2">
            <Button disabled={!file || upload.isPending} onClick={start}>
              {upload.isPending && <Spinner />}
              {dryRun ? t('import.check') : t('import.start')}
            </Button>
            <Button
              variant="outline"
              nativeButton={false}
              render={<Link to="/transfers" />}
            >
              {t('import.mine')}
            </Button>
          </div>
          {percent !== undefined && (
            <Progress
              value={percent}
              aria-label={t('import.uploading')}
              className="flex-col"
            >
              <p className="text-sm text-muted-foreground">
                {t('import.uploadingPercent', { percent })}
              </p>
            </Progress>
          )}
          {jobId && <TransferStatus id={jobId} />}
        </>
      )}
    </Page>
  );
}

/** A CSV's or JSON array's headers and its first row's values: what the mapping shows. */
async function fileProfile(
  file: File,
): Promise<{ headers: string[]; sample: string[] }> {
  // Only the first object or lines are needed: a bounded read keeps a large
  // upload from being copied wholesale to JS memory.
  const text = await file
    .slice(0, 1024 * 1024)
    .arrayBuffer()
    .then((start) => decodeText(start, start.byteLength < file.size))
    .catch(() => '');
  if (file.name.toLowerCase().endsWith('.json')) {
    try {
      const value: unknown = JSON.parse(text);
      const first = Array.isArray(value) ? value[0] : undefined;
      if (!first || typeof first !== 'object')
        return { headers: [], sample: [] };
      const entries = Object.entries(first as Record<string, unknown>);
      return {
        headers: entries.map(([key]) => key),
        sample: entries.map(([, cell]) =>
          typeof cell === 'object' ? JSON.stringify(cell) : String(cell ?? ''),
        ),
      };
    } catch {
      return { headers: [], sample: [] };
    }
  }
  if (!file.name.toLowerCase().endsWith('.csv'))
    return { headers: [], sample: [] };
  // The first two lines are enough (a quoted line break aside, which only
  // shortens the sample), below the blank rows the import leaves out.
  const lines = text
    .replace(/^[\s,]*\n/, '')
    .split(/\r?\n/, 2)
    .join('\n');
  const [headers = [], sample = []] = parseCsv(lines);
  return { headers: headers.map((cell) => cell.trim()), sample };
}
