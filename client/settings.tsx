import {
  type PluginSurfaceProps,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { archiveCleanerSettings } from "../shared/contracts";
import { messages } from "./messages";

export function ArchiveSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(archiveCleanerSettings);
  const toast = useToast();
  const [draftBackupDir, setDraftBackupDir] = useState("");
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    if (settings.status === "ready" && !initialized) {
      setDraftBackupDir(settings.values.backupDir);
      setInitialized(true);
    }
  }, [settings, initialized]);

  if (settings.status === "loading") {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>{t("settingsLoading")}</Text>
      </View>
    );
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title={t("settingsSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("settingsLoadError")}
            hint={settings.error}
            actionLabel={t("settingsReset")}
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const currentValues = settings.values;
  const revision = settings.revision;

  async function saveBackupDir() {
    const ok = await settings.save(
      {
        ...currentValues,
        backupDir: draftBackupDir.trim(),
      },
      revision,
    );
    if (ok) {
      toast.show(t("settingsSavedPath"), { variant: "success" });
    } else if (settings.saveError) {
      toast.error(settings.saveError);
    }
  }

  async function toggleDeleteOwnedDir(value: boolean) {
    const ok = await settings.save(
      {
        ...currentValues,
        deleteOwnedWorkspaceDir: value,
      },
      revision,
    );
    if (ok) {
      toast.show(t("settingsSaved"), { variant: "success" });
    } else if (settings.saveError) {
      toast.error(settings.saveError);
    }
  }

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title={t("settingsSectionTitle")}>
        <SettingsCard>
          <SettingsInput
            label={t("settingsBackupDirLabel")}
            hint={t("settingsBackupDirHint")}
            placeholder={t("settingsBackupDirPlaceholder")}
            initialValue={currentValues.backupDir}
            onChangeText={setDraftBackupDir}
            disabled={settings.saving}
          />
          <SettingsAction
            label={t("settingsSavePathLabel")}
            hint={settings.saveError ?? t("settingsSavePathHint")}
            actionLabel={settings.saving ? t("settingsSaving") : t("settingsSave")}
            disabled={settings.saving}
            onPress={() => void saveBackupDir()}
          />
          <SettingsSwitch
            label={t("settingsDeleteDirLabel")}
            hint={t("settingsDeleteDirHint")}
            value={currentValues.deleteOwnedWorkspaceDir}
            disabled={settings.saving}
            onValueChange={(val) => void toggleDeleteOwnedDir(val)}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
