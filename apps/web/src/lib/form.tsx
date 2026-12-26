import { createFormHook, createFormHookContexts } from '@tanstack/react-form';
import { QueryClientContext } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription } from '@nestjs-monorepo/ui/components/alert';
import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from '@nestjs-monorepo/ui/components/field';
import { Input } from '@nestjs-monorepo/ui/components/input';
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSlot,
} from '@nestjs-monorepo/ui/components/input-otp';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@nestjs-monorepo/ui/components/select';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import { Calendar } from '@nestjs-monorepo/ui/components/calendar';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@nestjs-monorepo/ui/components/input-group';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@nestjs-monorepo/ui/components/popover';
import { Textarea } from '@nestjs-monorepo/ui/components/textarea';
import { LazyMarkdownEditor } from '@/components/markdown/lazy';
import { PersonPicker } from '@/components/person-picker';
import { RecordPicker } from '@/components/records/record-picker';
import { usePeopleNames } from '@/lib/people';
import type { RecordFilter } from '@/lib/record-names';
import { focusFirstInvalid, rememberFormElement } from '@/lib/form-focus';
import { useWritesPaused } from '@/lib/mode';
import { meQuery, sessionIdentity, type Me } from '@/lib/session';
import { CalendarIcon, CircleAlertIcon } from 'lucide-react';
import {
  useCallback,
  useContext,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';

// TanStack Form's form composition (its "Form Composition" guide): the
// shadcn Field markup of its TanStack Form docs, bound once, so a form is
// `<form.AppField name="email" children={(f) => <f.TextField … />} />`.

export const { fieldContext, useFieldContext, formContext, useFormContext } =
  createFormHookContexts();

/** Whether the field shows its errors: touched (or submitted) and invalid. */
function useInvalid() {
  const field = useFieldContext<unknown>();
  return field.state.meta.isTouched && !field.state.meta.isValid;
}

/**
 * The ids that tie a control to its label, its hint and its error message.
 * shadcn's Field primitives only lay the markup out (the docs set
 * `aria-invalid` on the control and leave the rest to the form), so without
 * `aria-describedby` a screen reader announces neither. `useId` keeps the
 * ids unique when the same field name is on the page twice (/onboarding's
 * email and password sections both ask for `currentPassword`; a dialog over a
 * page). Hand-rolled fields use it too (custom-field-inputs.tsx).
 */
export function useDescribedBy(hasDescription: boolean, invalid: boolean) {
  const base = useId();
  const descriptionId = `${base}-description`;
  const errorId = `${base}-error`;
  const ids = [hasDescription && descriptionId, invalid && errorId].filter(
    Boolean,
  );
  return {
    controlId: `${base}-control`,
    descriptionId,
    errorId,
    describedBy: ids.length > 0 ? ids.join(' ') : undefined,
  };
}

/** The field's <form>, where a failed submit's focus goes (lib/form-focus.ts). */
function useFormElementRef() {
  const { form } = useFieldContext<unknown>();
  return useCallback(
    (element: HTMLDivElement | null) => rememberFormElement(form, element),
    [form],
  );
}

function TextField(props: {
  label: ReactNode;
  type?: 'text' | 'email' | 'password';
  autoComplete?: string;
  description?: ReactNode;
  /** Next to the label (a "forgot your password?" link). */
  aside?: ReactNode;
  autoFocus?: boolean;
  placeholder?: string;
}) {
  const field = useFieldContext<string>();
  const invalid = useInvalid();
  const {
    controlId: id,
    descriptionId,
    errorId,
    describedBy,
  } = useDescribedBy(Boolean(props.description), invalid);
  const formRef = useFormElementRef();
  return (
    <Field ref={formRef} data-invalid={invalid}>
      {props.aside ? (
        <div className="flex items-center">
          <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
          <div className="ms-auto text-sm">{props.aside}</div>
        </div>
      ) : (
        <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
      )}
      <Input
        id={id}
        name={field.name}
        type={props.type ?? 'text'}
        autoComplete={props.autoComplete}
        autoFocus={props.autoFocus}
        placeholder={props.placeholder}
        value={field.state.value}
        onBlur={field.handleBlur}
        onChange={(event) => field.handleChange(event.target.value)}
        aria-invalid={invalid}
        aria-describedby={describedBy}
      />
      {props.description && (
        <FieldDescription id={descriptionId}>
          {props.description}
        </FieldDescription>
      )}
      {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
    </Field>
  );
}

/** A calendar day as the API takes it, `2026-01-31`, from a picked date (its local day). */
const isoDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** `2026-01-31` as that local day; undefined for anything else (a half-typed one). */
function dayOf(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  );
  return isoDay(date) === value ? date : undefined;
}

/**
 * A calendar day (a `date` field): shadcn's "date picker with input", the
 * day typed as `2026-01-31` or picked on the calendar its button opens.
 * The value is that text, '' for none.
 */
function DateField(props: {
  label: string;
  description?: ReactNode;
  autoFocus?: boolean;
}) {
  const { t } = useTranslation();
  const field = useFieldContext<string>();
  const invalid = useInvalid();
  const [open, setOpen] = useState(false);
  const {
    controlId: id,
    descriptionId,
    errorId,
    describedBy,
  } = useDescribedBy(Boolean(props.description), invalid);
  const formRef = useFormElementRef();
  const day = dayOf(field.state.value);
  return (
    <Field ref={formRef} data-invalid={invalid}>
      <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
      <InputGroup>
        <InputGroupInput
          id={id}
          name={field.name}
          placeholder="2026-01-31"
          inputMode="numeric"
          autoComplete="off"
          autoFocus={props.autoFocus}
          value={field.state.value}
          onBlur={field.handleBlur}
          onChange={(event) => field.handleChange(event.target.value)}
          aria-invalid={invalid}
          aria-describedby={describedBy}
        />
        <InputGroupAddon align="inline-end">
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
              render={
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t('form.pickDate', { label: props.label })}
                />
              }
            >
              <CalendarIcon />
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="end">
              <Calendar
                mode="single"
                captionLayout="dropdown"
                selected={day}
                defaultMonth={day}
                onSelect={(date) => {
                  field.handleChange(date ? isoDay(date) : '');
                  field.handleBlur();
                  setOpen(false);
                }}
              />
            </PopoverContent>
          </Popover>
        </InputGroupAddon>
      </InputGroup>
      {props.description && (
        <FieldDescription id={descriptionId}>
          {props.description}
        </FieldDescription>
      )}
      {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
    </Field>
  );
}

/** Longer text (a note's body): shadcn's Textarea. */
function TextAreaField(props: {
  label: ReactNode;
  description?: ReactNode;
  rows?: number;
  placeholder?: string;
}) {
  const field = useFieldContext<string>();
  const invalid = useInvalid();
  const {
    controlId: id,
    descriptionId,
    errorId,
    describedBy,
  } = useDescribedBy(Boolean(props.description), invalid);
  const formRef = useFormElementRef();
  return (
    <Field ref={formRef} data-invalid={invalid}>
      <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
      <Textarea
        id={id}
        name={field.name}
        rows={props.rows ?? 8}
        placeholder={props.placeholder}
        value={field.state.value}
        onBlur={field.handleBlur}
        onChange={(event) => field.handleChange(event.target.value)}
        aria-invalid={invalid}
        aria-describedby={describedBy}
      />
      {props.description && (
        <FieldDescription id={descriptionId}>
          {props.description}
        </FieldDescription>
      )}
      {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
    </Field>
  );
}

/**
 * Longer text as Markdown, edited in a rich text editor (Tiptap, loaded when
 * the field first shows). The form's value stays the Markdown string.
 */
function MarkdownField(props: { label: ReactNode; description?: ReactNode }) {
  const field = useFieldContext<string>();
  const invalid = useInvalid();
  const {
    controlId: id,
    descriptionId,
    errorId,
    describedBy,
  } = useDescribedBy(Boolean(props.description), invalid);
  const labelId = `${id}-label`;
  const formRef = useFormElementRef();
  return (
    <Field ref={formRef} data-invalid={invalid}>
      <FieldLabel id={labelId}>{props.label}</FieldLabel>
      <LazyMarkdownEditor
        id={id}
        value={field.state.value}
        onChange={field.handleChange}
        onBlur={field.handleBlur}
        labelledBy={labelId}
        describedBy={describedBy}
        invalid={invalid}
      />
      {props.description && (
        <FieldDescription id={descriptionId}>
          {props.description}
        </FieldDescription>
      )}
      {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
    </Field>
  );
}

/** A six-digit code (an authenticator's), shadcn's input-otp. */
function CodeField(props: {
  label: ReactNode;
  description?: ReactNode;
  autoFocus?: boolean;
  /** Called with the sixth digit (submits the form). */
  onComplete?: () => void;
}) {
  const field = useFieldContext<string>();
  const invalid = useInvalid();
  const {
    controlId: id,
    descriptionId,
    errorId,
    describedBy,
  } = useDescribedBy(Boolean(props.description), invalid);
  const formRef = useFormElementRef();
  return (
    <Field ref={formRef} data-invalid={invalid} className="items-center">
      <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
      <InputOTP
        id={id}
        name={field.name}
        maxLength={6}
        inputMode="numeric"
        pattern="^[0-9]*$"
        autoComplete="one-time-code"
        autoFocus={props.autoFocus}
        value={field.state.value}
        onChange={field.handleChange}
        onBlur={field.handleBlur}
        onComplete={props.onComplete}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        containerClassName="justify-center"
      >
        <InputOTPGroup>
          {[0, 1, 2, 3, 4, 5].map((index) => (
            <InputOTPSlot key={index} index={index} aria-invalid={invalid} />
          ))}
        </InputOTPGroup>
      </InputOTP>
      {props.description && (
        <FieldDescription id={descriptionId}>
          {props.description}
        </FieldDescription>
      )}
      {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
    </Field>
  );
}

/** One of a list (a language, a time zone): shadcn's Select (Base UI). */
function SelectField(props: {
  label: ReactNode;
  description?: ReactNode;
  options: { value: string; label: string }[];
  placeholder?: string;
}) {
  const field = useFieldContext<string>();
  const invalid = useInvalid();
  const {
    controlId: id,
    descriptionId,
    errorId,
    describedBy,
  } = useDescribedBy(Boolean(props.description), invalid);
  const formRef = useFormElementRef();
  return (
    <Field ref={formRef} data-invalid={invalid}>
      <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
      <Select
        name={field.name}
        items={props.options}
        // '' is nothing chosen, unless an option says so ("None").
        value={
          field.state.value ||
          (props.options.some((option) => option.value === '') ? '' : null)
        }
        onValueChange={(value) => field.handleChange(value ?? '')}
      >
        <SelectTrigger
          id={id}
          className="w-full"
          aria-invalid={invalid}
          aria-describedby={describedBy}
        >
          <SelectValue placeholder={props.placeholder} />
        </SelectTrigger>
        <SelectContent>
          {props.options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {props.description && (
        <FieldDescription id={descriptionId}>
          {props.description}
        </FieldDescription>
      )}
      {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
    </Field>
  );
}

/**
 * A member of the tenant (a `user` field, an assignee): PersonPicker,
 * searching the people by name; the value is their key (`user:<id>`), ''
 * for none. Its input starts with the current person's name, once known.
 */
function PersonField(props: {
  label: string;
  description?: ReactNode;
  placeholder?: string;
}) {
  const field = useFieldContext<string>();
  const invalid = useInvalid();
  const {
    controlId: id,
    descriptionId,
    errorId,
    describedBy,
  } = useDescribedBy(Boolean(props.description), invalid);
  const formRef = useFormElementRef();
  const names = usePeopleNames([field.state.value]);
  return (
    <Field ref={formRef} data-invalid={invalid}>
      <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
      <PersonPicker
        id={id}
        label={props.label}
        value={field.state.value}
        initialLabel={names.get(field.state.value)}
        onChange={(key) => {
          field.handleChange(key);
          field.handleBlur();
        }}
        placeholder={props.placeholder}
        invalid={invalid}
        describedBy={describedBy}
      />
      {props.description && (
        <FieldDescription id={descriptionId}>
          {props.description}
        </FieldDescription>
      )}
      {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
    </Field>
  );
}

/**
 * A reference to a record (a `ref` field): RecordPicker, searching the
 * target subject's records by title; the value is the picked record's id,
 * '' for none.
 */
function RecordField(props: {
  label: string;
  /** The target's subject (`Customer`), as the field's `ref` names it. */
  subject: string;
  /** Only the records these filters of the target's list keep: `{ productId }` (RecordPicker). */
  filter?: RecordFilter;
  description?: ReactNode;
  placeholder?: string;
  /**
   * Shown greyed out, not picked from: a picker that waits for another
   * field (a substatus until its status is chosen: `disabled={!statusId}`).
   */
  disabled?: boolean;
}) {
  const field = useFieldContext<string>();
  const invalid = useInvalid();
  const {
    controlId: id,
    descriptionId,
    errorId,
    describedBy,
  } = useDescribedBy(Boolean(props.description), invalid);
  const formRef = useFormElementRef();
  return (
    <Field
      ref={formRef}
      data-invalid={invalid}
      data-disabled={props.disabled || undefined}
    >
      <FieldLabel htmlFor={id}>{props.label}</FieldLabel>
      <RecordPicker
        id={id}
        label={props.label}
        subject={props.subject}
        filter={props.filter}
        value={field.state.value}
        onChange={(value) => {
          field.handleChange(value);
          field.handleBlur();
        }}
        placeholder={props.placeholder}
        invalid={invalid}
        describedBy={describedBy}
        disabled={props.disabled}
      />
      {props.description && (
        <FieldDescription id={descriptionId}>
          {props.description}
        </FieldDescription>
      )}
      {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
    </Field>
  );
}

/**
 * The submit button: disabled and spinning while the form submits, and
 * disabled while the API refuses writes (read-only or maintenance mode, the
 * banner says why) unless the form's route stays open in both
 * (`allowInMaintenance`, as the API's `@AllowInMaintenance()`).
 */
function SubmitButton(props: {
  children: ReactNode;
  disabled?: boolean;
  className?: string;
  allowInMaintenance?: boolean;
}) {
  const form = useFormContext();
  const paused = useWritesPaused() && !props.allowInMaintenance;
  return (
    <form.Subscribe selector={(state) => state.isSubmitting}>
      {(submitting) => (
        <Button
          type="submit"
          className={props.className}
          disabled={submitting || props.disabled || paused}
        >
          {submitting && <Spinner />}
          {props.children}
        </Button>
      )}
    </form.Subscribe>
  );
}

const formHooks = createFormHook({
  fieldContext,
  formContext,
  fieldComponents: {
    TextField,
    TextAreaField,
    MarkdownField,
    CodeField,
    SelectField,
    RecordField,
    PersonField,
    DateField,
  },
  formComponents: { SubmitButton },
});

/**
 * Shared submit fence for forms: a form keeps its draft in component state,
 * while another tab can change the cookie and the server-confirmed session.
 * The first submit after that change asks before sending the existing values;
 * cancelling leaves the draft untouched. Keeping this at the app form hook
 * protects every editor that uses the established form pattern.
 */
function useAppFormImpl(props: unknown) {
  const staleDraftSession = useStaleDraftSession();
  const options = props as {
    onSubmit?: (args: unknown) => unknown;
    onSubmitInvalid?: (args: unknown) => unknown;
    [key: string]: unknown;
  };
  const { onSubmit, onSubmitInvalid } = options;
  return formHooks.useAppForm({
    ...options,
    onSubmit: async (args: unknown) => {
      if (staleDraftSession()) return;
      return onSubmit?.(args);
    },
    // The checks failed: the focus goes to the first invalid field
    // (the forms are `noValidate`, so the browser does not).
    onSubmitInvalid: (args: { formApi: object }) => {
      focusFirstInvalid(args.formApi);
      return onSubmitInvalid?.(args);
    },
  } as never);
}

// Keep TanStack Form's generic call signature. Extracting it with
// `Parameters<>` would turn each form's values into `unknown` at its callers.
export const useAppForm =
  useAppFormImpl as unknown as typeof formHooks.useAppForm;

/**
 * A part of a big form as its own component, which is given the form (the
 * "Form Composition" guide, "Breaking big forms into smaller pieces").
 * `defaultValues` only types it: the values are the form's.
 */
export const { withForm } = formHooks;

/**
 * The shared app form hook calls this before every submit. The non-form
 * composer calls it at its own submit boundary. `true` means the server-read
 * identity changed since the draft was opened: the first attempt sends
 * nothing, keeps the input and warns; the next explicit submit is the user's
 * decision to send those same values under the session now on screen.
 */
export function useStaleDraftSession() {
  const queryClient = useContext(QueryClientContext);
  const { t } = useTranslation();
  const initialSession = queryClient?.getQueryState<Me | null>(
    meQuery.queryKey,
  );
  const begun = useRef<string | null | undefined>(
    initialSession?.status === 'success'
      ? sessionIdentity(initialSession.data)
      : undefined,
  );
  return () => {
    if (!queryClient) return false;
    const now = sessionIdentity(
      queryClient.getQueryData<Me | null>(meQuery.queryKey),
    );
    // Public auth forms can mount before /auth/me has answered. Their first
    // submit establishes the session baseline; signed-in app forms mount only
    // after the route's session read and therefore still detect later changes.
    if (begun.current === undefined) {
      begun.current = now;
      return false;
    }
    if (now === begun.current) {
      return false;
    }
    // The first attempt is held. The user reads the warning, then chooses
    // whether to submit these same values under the session now on screen.
    begun.current = now;
    window.alert(t('app.staleDraft'));
    return true;
  };
}

/** A form's error that belongs to no field (the problem's `detail`). */
export function FormAlert(props: { message?: string }) {
  if (!props.message) {
    return null;
  }
  return (
    <Alert variant="destructive" role="alert">
      <CircleAlertIcon />
      <AlertDescription>{props.message}</AlertDescription>
    </Alert>
  );
}
