// Framed TUI dialog kit for @estebanforge Pi extensions. Dialog pattern
// adapted from pi-subagent-manager (MIT); see LICENSE for attribution.
export {
	DIALOG_OPTIONS,
	dialogBlocked,
	dialogHeight,
	dialogText,
	frameDialog,
	type DialogHost,
	type FrameTheme,
} from "./frame.ts";
export {
	canOpenDialog,
	dialogMenu,
	DialogMenu,
	type DialogContext,
	type DialogRow,
	type DialogTab,
} from "./menu.ts";
export { dialogInput, InputView, type DialogInputOptions } from "./input.ts";
export {
	assertChoiceOptions,
	ChoiceView,
	dialogChoice,
	MAX_CHOICE_OPTIONS,
	type ChoiceDialogOptions,
	type ChoiceOption,
} from "./choice.ts";
