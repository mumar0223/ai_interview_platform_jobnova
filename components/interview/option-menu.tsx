"use client";

import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** A shadcn dropdown menu used as a single-choice picker (instead of a native select). */
export function OptionMenu<K extends string>({
  options,
  value,
  onChange,
  placeholder,
}: {
  options: Record<K, string>;
  value: K | undefined;
  onChange: (value: K) => void;
  placeholder: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" className="w-full justify-between font-normal" />}>
        <span className={value ? "truncate" : "truncate text-muted-foreground"}>{value ? options[value] : placeholder}</span>
        <ChevronDown className="text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-(--anchor-width)">
        <DropdownMenuRadioGroup value={value ?? ""} onValueChange={(v) => onChange(v as K)}>
          {(Object.entries(options) as [K, string][]).map(([key, label]) => (
            <DropdownMenuRadioItem key={key} value={key} closeOnClick>
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
