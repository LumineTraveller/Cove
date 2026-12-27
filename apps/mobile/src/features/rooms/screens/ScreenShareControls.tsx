import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  NativeModules,
  ScrollView,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SharingModal as Modal } from '../../../components/SharingModal';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Activity, ScreenShare, X } from 'lucide-react-native';
import type { useMobileScreenShare } from '../../media/screen/useMobileScreenShare';
import { SCREEN_CAPTURE_SCALES } from '../../media/screen/screenCaptureSettings';
import { useScreenSharingPreferences } from '../../media/screen/useScreenSharingPreferences';
import { phoneControlAvailable, supportsPhoneControl } from '../../remote-control/usePhoneControl';
import { useCoveTheme } from '../../settings/ThemeProvider';
import { useRoomStyles } from './roomStyles';

export function ScreenShareControls({
  media,
  onDiagnostics,
}: {
  onDiagnostics?: () => void;
  media: ReturnType<typeof useMobileScreenShare> & { inVoice: boolean };
}) {
  const { colors } = useCoveTheme();
  const styles = useRoomStyles();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [allowControl, setAllowControl] = useState(false);
  const [preferSoftwareAvc, setPreferSoftwareAvc] = useState(false);
  const [openingSettings, setOpeningSettings] = useState(false);
  const [controlError, setControlError] = useState('');
  const [systemTaps, setSystemTaps] = useState(false);
  useEffect(() => {
    if (!settingsOpen || !NativeModules.CoveRemoteReceiver?.systemTouchDots) return;
    let active = true;
    const refresh = () => {
      void NativeModules.CoveRemoteReceiver.systemTouchDots().then((on: boolean) => {
        if (active) setSystemTaps(on);
      }).catch(() => {});
    };
    refresh();
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') refresh();
    });
    return () => { active = false; listener.remove(); };
  }, [settingsOpen]);
  const openTaps = () => {
    Alert.alert('系统触摸提示', '在开发者选项中切换「显示点按操作」。开启后，其他应用中的触摸也会显示白点，停止共享后仍然有效。', [
      { text: '取消', style: 'cancel' },
      { text: '开发者选项', onPress: () => {
        void Linking.sendIntent('android.settings.APPLICATION_DEVELOPMENT_SETTINGS').catch(() =>
          Alert.alert('请打开系统设置', '在设置中搜索「开发者选项」，找到「显示点按操作」。'));
      } },
    ]);
  };
  const {
    includeScreenAudio,
    setIncludeScreenAudio,
    screenCaptureScale,
    setScreenCaptureScale,
  } = useScreenSharingPreferences();
  const {
    inVoice,
    sharingScreen,
    sharingScreenAudio,
    screenSharingBusy,
    screenSharingError,
    screenViewerCount,
    canShareScreenAudio,
    canPreferSoftwareAvc,
    clearScreenSharingError,
    startScreenShare,
    stopScreenShare,
    phoneControl,
    allowPhoneControl,
    stopPhoneControl,
  } = media;
  const includeAudio = canShareScreenAudio && includeScreenAudio;
  const canStart = inVoice && !screenSharingBusy && !sharingScreen;
  const closeSettings = () => {
    stopScreenShare();
    setSettingsOpen(false);
    setOpeningSettings(false);
    setAllowControl(false);
  };
  useEffect(() => {
    if (!openingSettings || !settingsOpen) return;
    let current = true;
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') return;
      void phoneControlAvailable().then(enabled => {
        if (!current) return;
        setOpeningSettings(false);
        setAllowControl(enabled);
        setControlError(enabled ? '' : '如系统在通话中限制设置，请先退出语音，在无障碍设置中开启「Cove 远程协助」再加入。');
      });
    });
    return () => { current = false; subscription.remove(); };
  }, [openingSettings, settingsOpen]);
  const toggleControl = async (enabled: boolean) => {
    setControlError('');
    if (!enabled) {
      setAllowControl(false);
      setOpeningSettings(false);
      return;
    }
    if (await phoneControlAvailable()) {
      setAllowControl(true);
      return;
    }
    Alert.alert('开启手机远控', '请在无障碍设置中开启「Cove 远程协助」。你同意具体成员的申请后，对方可以在共享的整个屏幕上点击、滑动和输入。点屏幕上的「结束远控」可随时停止。', [
      { text: '取消', style: 'cancel' },
      { text: '前往设置', onPress: () => {
        setOpeningSettings(true);
        void Linking.sendIntent('android.settings.ACCESSIBILITY_SETTINGS').catch(() => {
          setOpeningSettings(false);
          setControlError('请在系统设置的无障碍服务中开启「Cove 远程协助」。');
        });
      } },
    ]);
  };
  const startSharing = async () => {
    if (allowControl && !(await phoneControlAvailable())) {
      setAllowControl(false);
      setControlError('远控服务已关闭，请重新开启或只共享画面。');
      return;
    }
    const started = await startScreenShare(
      includeAudio, screenCaptureScale, allowControl, !!canPreferSoftwareAvc && preferSoftwareAvc,
    );
    if (started) {
      setSettingsOpen(false);
      setOpeningSettings(false);
      setAllowControl(false);
    }
  };

  return (
    <>
      <View style={styles.ownScreenCard} testID="own-screen-sharing">
        <View style={styles.ownScreenCopy}>
          {sharingScreen && onDiagnostics ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="共享诊断"
              style={styles.volumeIconButton}
              onPress={onDiagnostics}
            >
              <Activity size={20} color={colors.blue} />
            </TouchableOpacity>
          ) : (
            <ScreenShare size={20} color={colors.amber} />
          )}
          <View style={styles.ownScreenText}>
            <Text style={styles.sectionTitle}>
              {sharingScreen ? '正在共享手机屏幕' : '共享手机屏幕'}
            </Text>
            {sharingScreen ? (
              <Text style={styles.sectionSubtitle}>
                {sharingScreenAudio ? '画面与音频' : '仅画面'} · {screenViewerCount}{' '}
                人观看
              </Text>
            ) : screenSharingBusy ? (
              <Text style={styles.sectionSubtitle}>正在启动共享…</Text>
            ) : null}
          </View>
        </View>
        {sharingScreen || screenSharingBusy ? (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel={sharingScreen ? '停止共享' : '取消启动共享'}
            style={styles.stopShareButton}
            onPress={stopScreenShare}
          >
            <Text style={styles.stopShareText}>
              {sharingScreen ? '停止共享' : '取消'}
            </Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="共享手机屏幕"
            style={styles.startShareButton}
            onPress={() => {
              clearScreenSharingError();
              setControlError('');
              setAllowControl(false);
              setSettingsOpen(true);
            }}
          >
            <Text style={styles.startShareText}>共享</Text>
          </TouchableOpacity>
        )}
      </View>
      {sharingScreen && phoneControl && (
        <View style={styles.ownScreenCard}>
          <View style={styles.ownScreenText}>
            <Text style={styles.sectionTitle} numberOfLines={2}>
              {phoneControl.phase === 'active' ? `${phoneControl.name} 正在控制手机`
                : phoneControl.phase === 'pending' ? `${phoneControl.name} 申请远控`
                : phoneControl.phase === 'starting' ? '正在开启远控…'
                : phoneControl.phase === 'ready' ? '允许成员申请远控' : '远控已关闭'}
            </Text>
            {phoneControl.phase === 'off' && phoneControl.error && (
              <Text style={styles.sectionSubtitle} accessibilityLiveRegion="polite">{phoneControl.error}</Text>
            )}
          </View>
          <TouchableOpacity
            accessibilityRole="button"
            style={phoneControl.phase === 'off' ? styles.startShareButton : styles.stopShareButton}
            onPress={phoneControl.phase === 'off' ? allowPhoneControl : stopPhoneControl}
          >
            <Text style={phoneControl.phase === 'off' ? styles.startShareText : styles.stopShareText}>
              {phoneControl.phase === 'off' ? '允许申请' : phoneControl.phase === 'active' ? '结束远控' : '关闭远控'}
            </Text>
          </TouchableOpacity>
        </View>
      )}
      {!settingsOpen && screenSharingError && (
        <Text style={styles.formError} accessibilityLiveRegion="polite">
          {screenSharingError}
        </Text>
      )}

      <Modal
        visible={settingsOpen}
        animationType="slide"
        onRequestClose={closeSettings}
      >
        <SafeAreaView style={styles.toolModal} edges={['top', 'right', 'bottom', 'left']}>
          <View style={styles.toolHeader}>
            <View style={[styles.toolHeaderIcon, styles.toolScreenIcon]}>
              <ScreenShare size={19} color={colors.amber} />
            </View>
            <Text style={[styles.headerCopy, styles.toolTitle]}>共享手机屏幕</Text>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="关闭屏幕共享设置"
              style={styles.iconButton}
              onPress={closeSettings}
            >
              <X size={20} color={colors.textMuted} />
            </TouchableOpacity>
          </View>
          <ScrollView contentContainerStyle={styles.toolContent}>
            <View style={styles.audioSettingsSection}>
              <Text style={styles.sectionTitle}>画面采集比例</Text>
              <View style={styles.limitPresets}>
                {SCREEN_CAPTURE_SCALES.map(({ value, label }) => {
                  const selected = screenCaptureScale === value;
                  return (
                    <TouchableOpacity
                      key={value}
                      accessibilityRole="radio"
                      accessibilityLabel={`画面采集比例：${label}`}
                      accessibilityState={{
                        checked: selected,
                        disabled: screenSharingBusy,
                      }}
                      disabled={screenSharingBusy}
                      style={[
                        styles.limitPreset,
                        selected && styles.screenScaleActive,
                        screenSharingBusy && styles.screenScaleDisabled,
                      ]}
                      onPress={() => setScreenCaptureScale(value)}
                    >
                      <Text style={styles.limitPresetText}>{label}</Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
            <View style={styles.screenShareOption}>
              <View style={styles.ownScreenText}>
                <Text style={styles.sectionTitle}>同时共享音频</Text>
                <Text style={styles.sectionSubtitle}>
                  {canShareScreenAudio
                    ? '共享应用播放的声音'
                    : '当前设备不支持共享应用音频'}
                </Text>
              </View>
              <Switch
                accessibilityLabel="同时共享音频"
                value={includeAudio}
                disabled={screenSharingBusy || !canShareScreenAudio}
                onValueChange={setIncludeScreenAudio}
              />
            </View>
            {supportsPhoneControl() && (
              <View style={styles.screenShareOption}>
                <View style={styles.ownScreenText}>
                  <Text style={styles.sectionTitle}>允许申请远控</Text>
                  <Text style={styles.sectionSubtitle}>仅限本次整屏共享，需逐次同意</Text>
                </View>
                <Switch
                  accessibilityLabel="允许申请远控"
                  value={allowControl}
                  disabled={screenSharingBusy}
                  onValueChange={toggleControl}
                />
              </View>
            )}
            {!!NativeModules.CoveRemoteReceiver?.systemTouchDots && (
              <View style={styles.screenShareOption}>
                <View style={styles.ownScreenText}>
                  <Text style={styles.sectionTitle}>触摸提示</Text>
                  <Text style={styles.sectionSubtitle}>
                    {systemTaps ? '已开启系统触摸白点' : 'Cove 内点按和远控点击显示白点'}
                  </Text>
                </View>
                <TouchableOpacity accessibilityRole="button" disabled={screenSharingBusy}
                  style={[styles.toolbarAction, { flex: 0, minWidth: 80 }]} onPress={openTaps}>
                  <Text style={styles.toolbarText}>{systemTaps ? '系统设置' : '其他应用'}</Text>
                </TouchableOpacity>
              </View>
            )}
            {canPreferSoftwareAvc && (
              <View style={styles.screenShareOption}>
                <View style={styles.ownScreenText}>
                  <Text style={styles.sectionTitle}>优先使用软件编码</Text>
                  <Text style={styles.sectionSubtitle}>硬件编码卡顿时可尝试，可能更耗电</Text>
                </View>
                <Switch
                  accessibilityLabel="优先使用软件编码"
                  value={preferSoftwareAvc}
                  disabled={screenSharingBusy}
                  onValueChange={setPreferSoftwareAvc}
                />
              </View>
            )}
            {!!controlError && <Text style={styles.formError} accessibilityLiveRegion="polite">{controlError}</Text>}
            {screenSharingError && (
              <Text style={styles.formError} accessibilityLiveRegion="polite">
                {screenSharingError}
              </Text>
            )}
            {!inVoice && !screenSharingError && (
              <Text style={styles.sectionSubtitle}>加入语音后即可开始共享。</Text>
            )}
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="开始共享手机屏幕"
              disabled={!canStart}
              style={[
                styles.submit,
                styles.screenSubmit,
                !canStart && styles.controlDisabled,
              ]}
              onPress={startSharing}
            >
              {screenSharingBusy && <ActivityIndicator color={colors.onScreen} />}
              <Text style={[styles.submitText, styles.screenSubmitText]}>
                {screenSharingBusy ? '正在启动共享…' : '开始共享'}
              </Text>
            </TouchableOpacity>
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </>
  );
}
