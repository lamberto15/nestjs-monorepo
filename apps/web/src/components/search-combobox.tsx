import {
  Combobox,
  ComboboxAnchor,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxTrigger,
} from '@nestjs-monorepo/ui/components/combobox';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDebouncedCallback } from '@/hooks/use-debounced-callback';

/**
 * Dice UI's combobox searched by the API as one types (`manualFiltering`):
 * the picker shared by PersonPicker, PrincipalPicker and RecordPicker, which
 * supply the search (`onSearch`, debounced) and its results.
 */
export function SearchCombobox(props: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSearch: (term: string) => void;
  /** `note`: what the list, not the input, shows after the name. */
  items: readonly { value: string; name: string; note?: string }[];
  /** What the list shows when it offers nothing (searching, failed, no match). */
  empty: string;
  /** The current value's name, once the caller knows it. */
  initialLabel?: string;
  placeholder: string;
  invalid?: boolean;
  /** The ids of the hint and the error the caller shows beside it (`useDescribedBy`). */
  describedBy?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  // Only while the list is open: else the input names the value.
  const [typed, setTyped] = useState<string>();
  const [picked, setPicked] = useState<{ value: string; name: string }>();
  const name = picked?.value === props.value ? picked.name : props.initialLabel;
  const search = useDebouncedCallback(props.onSearch, 250);

  return (
    <Combobox
      value={props.value}
      onValueChange={(value) => {
        setPicked(props.items.find((item) => item.value === value));
        props.onChange(value);
      }}
      // No onInputValueChange: on leaving, Dice UI blanks a name it did not see picked.
      inputValue={typed ?? (props.value && name) ?? ''}
      onOpenChange={(open) => {
        if (!open) {
          setTyped(undefined);
          search('');
        }
      }}
      manualFiltering
      openOnFocus
      disabled={props.disabled}
    >
      <ComboboxAnchor>
        <ComboboxInput
          id={props.id}
          aria-label={props.label}
          aria-invalid={props.invalid}
          aria-describedby={props.describedBy}
          placeholder={props.placeholder}
          onChange={(event) => {
            setTyped(event.target.value);
            search(event.target.value);
          }}
        />
        <ComboboxTrigger
          aria-label={
            props.label
              ? t('combobox.toggle', { label: props.label })
              : t('combobox.toggleDefault')
          }
        />
      </ComboboxAnchor>
      <ComboboxContent>
        <ComboboxEmpty keepVisible={props.items.length === 0}>
          {props.empty}
        </ComboboxEmpty>
        {props.items.map((item) => (
          <ComboboxItem key={item.value} value={item.value} label={item.name}>
            {item.name}
            {item.note && (
              <span className="ms-1 text-muted-foreground">{item.note}</span>
            )}
          </ComboboxItem>
        ))}
      </ComboboxContent>
    </Combobox>
  );
}
