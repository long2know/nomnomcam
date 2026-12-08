import { useId } from "react";
import { Modal, ScrollView, StyleSheet, View } from "react-native";
import { createThemedStyles } from "./appearance";
import { space } from "./tokens";
import { Action, ActionGroup, Body, Card, Heading } from "./ui";

export function ConfirmationDialog({ open, title, description, confirmLabel, confirmVariant = "danger", onCancel, onConfirm }: {
  open: boolean; title: string; description: string; confirmLabel: string; onCancel: () => void; onConfirm: () => void;
  confirmVariant?: "danger" | "primary";
}) {
  const styles = useStyles();
  const id = useId();
  if (!open) return null;

  return (
    <Modal transparent animationType="none" onRequestClose={onCancel} aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}>
      <ScrollView style={styles.overlay} contentContainerStyle={styles.center}>
        <View style={styles.dialog}>
          <Card>
            <Heading level={2} id={`${id}-title`}>{title}</Heading>
            <View nativeID={`${id}-description`}><Body>{description}</Body></View>
            <ActionGroup>
              <Action variant="secondary" onPress={onCancel}>Cancel</Action>
              <Action variant={confirmVariant} onPress={onConfirm}>{confirmLabel}</Action>
            </ActionGroup>
          </Card>
        </View>
      </ScrollView>
    </Modal>
  );
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  overlay: { backgroundColor: color.overlay },
  center: { flexGrow: 1, justifyContent: "center", alignItems: "center", padding: space.l },
  dialog: { width: "100%", maxWidth: 440 },
}));
