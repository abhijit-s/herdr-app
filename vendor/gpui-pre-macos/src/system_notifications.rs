//! System notifications through the `UNUserNotificationCenter` API.
//!
//! Everything here runs lazily: nothing touches the notification center (and
//! so nothing can trigger the authorization prompt or the framework's
//! not-in-a-bundle abort) until the application posts a notification or
//! registers a response callback.
//!
//! Notification-center calls can synchronously wait for the macOS service.
//! A single worker owns the center so those waits never block the UI, while
//! preserving the order of posting and dismissing notifications.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc::{Sender, channel};

use block2::RcBlock;
use futures::StreamExt as _;
use futures::channel::{mpsc, oneshot};
use gpui::{
    BackgroundExecutor, ForegroundExecutor, SharedString, SystemNotification,
    SystemNotificationAction, SystemNotificationResponse, SystemNotificationSound, Task,
};
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::{Bool, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, msg_send};
use objc2_foundation::{
    NSArray, NSBundle, NSError, NSObject, NSObjectProtocol, NSSet, NSString, NSURL,
};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationAction, UNNotificationActionOptions, UNNotificationAttachment,
    UNNotificationCategory, UNNotificationCategoryOptions, UNNotificationDefaultActionIdentifier,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNNotificationSettings, UNNotificationSound, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};

type ResponseCallback = Rc<RefCell<Option<Box<dyn FnMut(SystemNotificationResponse)>>>>;

#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(crate) enum NotificationCommand {
    Show(SystemNotification),
    Dismiss(SharedString),
    /// HERDR: reads the authorization status into `allowed`.
    RefreshAllowed,
}

// HERDR: the authorization status last read, shared with the worker.
const ALLOWED_UNKNOWN: u8 = 0;
const ALLOWED_YES: u8 = 1;
const ALLOWED_NO: u8 = 2;

pub(crate) struct SystemNotificationState {
    initialized: bool,
    commands: Option<Sender<(NotificationCommand, oneshot::Sender<()>)>>,
    /// HERDR: `ALLOWED_*`, written by the worker's completion handlers.
    allowed: Arc<AtomicU8>,
    callback: ResponseCallback,
    /// The center's `delegate` property is weak; keeping the delegate retained
    /// here keeps response handling alive for the app's lifetime.
    _delegate: Option<Retained<NotificationResponseDelegate>>,
    _response_task: Option<Task<()>>,
}

impl SystemNotificationState {
    pub(crate) fn new() -> Self {
        Self {
            initialized: false,
            commands: None,
            allowed: Arc::new(AtomicU8::new(ALLOWED_UNKNOWN)),
            callback: Rc::new(RefCell::new(None)),
            _delegate: None,
            _response_task: None,
        }
    }

    pub(crate) fn send(
        &mut self,
        foreground_executor: &ForegroundExecutor,
        background_executor: &BackgroundExecutor,
        command: NotificationCommand,
    ) -> Task<()> {
        self.initialize(foreground_executor);
        let Some(commands) = &self.commands else {
            return Task::ready(());
        };
        let (completed, completion) = oneshot::channel();
        if let Err(error) = commands.send((command, completed)) {
            log::error!("system notification worker disconnected: {error}");
            return Task::ready(());
        }
        background_executor.spawn(async move {
            if let Err(error) = completion.await {
                log::error!(
                    "system notification worker stopped before completing a command: {error}"
                );
            }
        })
    }

    /// HERDR: `Some(false)` without an app bundle or once authorization is
    /// denied; not determined counts as allowed, as posting asks. Returns the
    /// status last read and queues a fresh read for next time, as the person
    /// may change it any time.
    pub(crate) fn allowed(&mut self, executor: &ForegroundExecutor) -> Option<bool> {
        self.initialize(executor);
        let Some(commands) = &self.commands else {
            return Some(false);
        };
        let known = match self.allowed.load(Ordering::Relaxed) {
            ALLOWED_YES => Some(true),
            ALLOWED_NO => Some(false),
            _ => None,
        };
        let (completed, _completion) = oneshot::channel();
        _ = commands.send((NotificationCommand::RefreshAllowed, completed));
        known
    }

    pub(crate) fn on_response(
        &mut self,
        executor: &ForegroundExecutor,
        callback: Box<dyn FnMut(SystemNotificationResponse)>,
    ) {
        self.initialize(executor);
        *self.callback.borrow_mut() = Some(callback);
    }

    fn initialize(&mut self, executor: &ForegroundExecutor) {
        if self.initialized {
            return;
        }
        self.initialized = true;

        // UserNotifications aborts outside an app bundle. Checking the bundle
        // does not contact the notification service.
        if NSBundle::mainBundle().bundleIdentifier().is_none() {
            log::info!("system notifications disabled: not running from an app bundle");
            return;
        }

        let (sender, mut receiver) = mpsc::unbounded();
        // Install the delegate before returning so a response delivered right
        // after registration (e.g. the click that launched the app) has
        // somewhere to go. Setting the delegate doesn't wait on the
        // notification service, unlike the calls handled by the worker.
        let delegate = autoreleasepool(|_| {
            let delegate = NotificationResponseDelegate::new(sender);
            UNUserNotificationCenter::currentNotificationCenter()
                .setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            delegate
        });
        self._delegate = Some(delegate);

        let (commands, pending_commands) = channel::<(NotificationCommand, oneshot::Sender<()>)>();
        let allowed = self.allowed.clone();
        let worker = std::thread::Builder::new()
            .name("system-notifications".into())
            .spawn(move || {
                let mut center = autoreleasepool(|_| {
                    let center = NotificationCenter::new(allowed);
                    center.refresh_allowed();
                    center
                });
                for (command, completed) in pending_commands {
                    autoreleasepool(|_| match command {
                        NotificationCommand::Show(notification) => center.show(notification),
                        NotificationCommand::Dismiss(tag) => center.dismiss(&tag),
                        NotificationCommand::RefreshAllowed => center.refresh_allowed(),
                    });
                    // The caller may stop waiting without cancelling the operation.
                    _ = completed.send(());
                }
            });
        if let Err(error) = worker {
            log::error!("failed to start system notification worker: {error}");
            return;
        }
        self.commands = Some(commands);

        // Responses arrive from the delegate on an arbitrary thread; this task
        // hands them to the registered callback on the main thread.
        let callback = self.callback.clone();
        self._response_task = Some(executor.spawn(async move {
            while let Some(response) = receiver.next().await {
                // Take the callback out for the call: it may re-enter the
                // platform (e.g. to dismiss the notification it was told
                // about) or replace itself.
                let taken = callback.borrow_mut().take();
                if let Some(mut taken) = taken {
                    taken(response);
                    callback.borrow_mut().get_or_insert(taken);
                }
            }
        }));
    }
}

struct NotificationCenter {
    center: Retained<UNUserNotificationCenter>,
    /// The union of every action set registered so far. Categories are shared
    /// by notifications with identical actions because macOS replaces the
    /// entire registered set whenever a category is added.
    categories:
        HashMap<Vec<SystemNotificationAction>, (SharedString, Retained<UNNotificationCategory>)>,
    authorization_requested: bool,
    /// HERDR: see `SystemNotificationState::allowed`.
    allowed: Arc<AtomicU8>,
}

impl NotificationCenter {
    fn new(allowed: Arc<AtomicU8>) -> Self {
        Self {
            center: UNUserNotificationCenter::currentNotificationCenter(),
            categories: HashMap::new(),
            authorization_requested: false,
            allowed,
        }
    }

    // HERDR: denied is the only status that stops a posted notification.
    fn refresh_allowed(&self) {
        let allowed = self.allowed.clone();
        let completion = RcBlock::new(move |settings: std::ptr::NonNull<UNNotificationSettings>| {
            // SAFETY: the center passes a valid settings object for the
            // duration of the callback.
            let status = unsafe { settings.as_ref() }.authorizationStatus();
            let value = if status == UNAuthorizationStatus::Denied {
                ALLOWED_NO
            } else {
                ALLOWED_YES
            };
            allowed.store(value, Ordering::Relaxed);
        });
        self.center
            .getNotificationSettingsWithCompletionHandler(&completion);
    }

    fn request_authorization(&mut self) {
        if self.authorization_requested {
            return;
        }
        self.authorization_requested = true;
        let allowed = self.allowed.clone();
        let completion = RcBlock::new(move |granted: Bool, error: *mut NSError| {
            allowed.store(
                if granted.as_bool() { ALLOWED_YES } else { ALLOWED_NO },
                Ordering::Relaxed,
            );
            // SAFETY: when non-null, `error` is a valid `NSError` for the
            // duration of the callback.
            if let Some(error) = unsafe { error.as_ref() } {
                log::warn!(
                    "system notification authorization failed: {}",
                    error.localizedDescription()
                );
            } else if !granted.as_bool() {
                log::info!("system notification authorization denied");
            }
        });
        self.center
            .requestAuthorizationWithOptions_completionHandler(
                // HERDR: without Badge, macOS hides the Dock badge that mods
                // set with setBadge.
                UNAuthorizationOptions::Alert
                    | UNAuthorizationOptions::Sound
                    | UNAuthorizationOptions::Badge,
                &completion,
            );
    }

    fn show(&mut self, notification: SystemNotification) {
        self.request_authorization();

        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&notification.title));
        content.setBody(&NSString::from_str(&notification.body));
        // HERDR: subtitle, sound (without one the notification is silent) and image.
        if !notification.subtitle.is_empty() {
            content.setSubtitle(&NSString::from_str(&notification.subtitle));
        }
        match &notification.sound {
            SystemNotificationSound::Silent => {}
            SystemNotificationSound::Default => {
                content.setSound(Some(&UNNotificationSound::defaultSound()));
            }
            SystemNotificationSound::Named(name) => {
                content.setSound(Some(&UNNotificationSound::soundNamed(&NSString::from_str(
                    name,
                ))));
            }
        }
        if let Some(image) = notification.image.as_deref().and_then(attachment) {
            content.setAttachments(&NSArray::from_retained_slice(&[image]));
        }
        if !notification.actions.is_empty() {
            let category_identifier = self.register_category(&notification.actions);
            content.setCategoryIdentifier(&NSString::from_str(&category_identifier));
        }

        // A nil trigger delivers immediately. Reusing the tag as the request
        // identifier makes a newer notification for the same tag replace the
        // older one.
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&notification.tag),
            &content,
            None,
        );
        let completion = RcBlock::new(|error: *mut NSError| {
            // SAFETY: when non-null, `error` is a valid `NSError` for the
            // duration of the callback.
            if let Some(error) = unsafe { error.as_ref() } {
                log::warn!(
                    "failed to deliver system notification: {}",
                    error.localizedDescription()
                );
            }
        });
        self.center
            .addNotificationRequest_withCompletionHandler(&request, Some(&completion));
    }

    fn register_category(&mut self, actions: &[SystemNotificationAction]) -> SharedString {
        if let Some((identifier, _category)) = self.categories.get(actions) {
            return identifier.clone();
        }

        let identifier = SharedString::from(format!(
            "gpui-system-notification-{}",
            self.categories.len()
        ));
        let platform_actions: Vec<Retained<UNNotificationAction>> = actions
            .iter()
            .map(|action| {
                UNNotificationAction::actionWithIdentifier_title_options(
                    &NSString::from_str(&action.id),
                    &NSString::from_str(&action.label),
                    UNNotificationActionOptions::empty(),
                )
            })
            .collect();
        let category =
            UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
                &NSString::from_str(&identifier),
                &NSArray::from_retained_slice(&platform_actions),
                &NSArray::new(),
                UNNotificationCategoryOptions::empty(),
            );

        self.categories
            .insert(actions.to_vec(), (identifier.clone(), category));
        let all: Vec<Retained<UNNotificationCategory>> = self
            .categories
            .values()
            .map(|(_identifier, category)| category.clone())
            .collect();
        self.center
            .setNotificationCategories(&NSSet::from_retained_slice(&all));
        identifier
    }

    fn dismiss(&self, tag: &str) {
        let identifiers = NSArray::from_retained_slice(&[NSString::from_str(tag)]);
        self.center
            .removePendingNotificationRequestsWithIdentifiers(&identifiers);
        self.center
            .removeDeliveredNotificationsWithIdentifiers(&identifiers);
    }
}

/// HERDR: an image file as an attachment. The notification center moves the
/// file into its own store once the request is added.
fn attachment(path: &std::path::Path) -> Option<Retained<UNNotificationAttachment>> {
    let url = NSURL::fileURLWithPath(&NSString::from_str(path.to_str()?));
    // SAFETY: no options dictionary is passed.
    match unsafe {
        UNNotificationAttachment::attachmentWithIdentifier_URL_options_error(
            &NSString::from_str("image"),
            &url,
            None,
        )
    } {
        Ok(attachment) => Some(attachment),
        Err(error) => {
            log::warn!(
                "system notification image {} not attached: {}",
                path.display(),
                error.localizedDescription()
            );
            None
        }
    }
}

struct DelegateIvars {
    sender: mpsc::UnboundedSender<SystemNotificationResponse>,
}

define_class!(
    // SAFETY: `NSObject` has no subclassing requirements and
    // `NotificationResponseDelegate` does not implement `Drop`.
    #[unsafe(super(NSObject))]
    #[ivars = DelegateIvars]
    struct NotificationResponseDelegate;

    unsafe impl NSObjectProtocol for NotificationResponseDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for NotificationResponseDelegate {
        // Called when the user activates a delivered notification, possibly on
        // a non-main thread; the channel hop hands the response to the
        // foreground task holding the receiver.
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive_notification_response(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion_handler: &block2::DynBlock<dyn Fn()>,
        ) {
            let tag = response.notification().request().identifier().to_string();
            let action = response.actionIdentifier();
            // The other well-known identifier, `UNNotificationDismissActionIdentifier`,
            // is only delivered for categories opting into dismiss callbacks,
            // which we never request.
            let action_id = if &*action == unsafe { UNNotificationDefaultActionIdentifier } {
                None
            } else {
                Some(SharedString::from(action.to_string()))
            };
            self.ivars()
                .sender
                .unbounded_send(SystemNotificationResponse {
                    tag: SharedString::from(tag),
                    action_id,
                })
                .ok();
            completion_handler.call(());
        }

        // Without this, macOS suppresses banners while the app is frontmost.
        // Posting is the application's decision; whether the app is focused is
        // its criterion to apply, not the platform's.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present_notification(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion_handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            completion_handler
                // HERDR: Sound, so a frontmost app's notification plays its sound.
                .call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound,));
        }
    }
);

impl NotificationResponseDelegate {
    fn new(sender: mpsc::UnboundedSender<SystemNotificationResponse>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(DelegateIvars { sender });
        // SAFETY: `NSObject`'s `init` is its designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt as _;

    // HERDR: `allowed` answers from the last read and queues a fresh one.
    #[gpui::test]
    fn test_notifications_allowed_reports_the_last_status_read(cx: &mut gpui::TestAppContext) {
        let mut unbundled = SystemNotificationState {
            initialized: true,
            ..SystemNotificationState::new()
        };
        assert_eq!(unbundled.allowed(&cx.foreground_executor), Some(false));

        let (sender, receiver) = channel();
        let mut state = SystemNotificationState {
            initialized: true,
            commands: Some(sender),
            ..SystemNotificationState::new()
        };
        assert_eq!(state.allowed(&cx.foreground_executor), None);
        state.allowed.store(ALLOWED_NO, Ordering::Relaxed);
        assert_eq!(state.allowed(&cx.foreground_executor), Some(false));
        state.allowed.store(ALLOWED_YES, Ordering::Relaxed);
        assert_eq!(state.allowed(&cx.foreground_executor), Some(true));
        let commands: Vec<_> = receiver.try_iter().map(|(command, _)| command).collect();
        let refresh = || NotificationCommand::RefreshAllowed;
        assert_eq!(commands, vec![refresh(), refresh(), refresh()]);
    }

    #[gpui::test]
    async fn test_notification_commands_do_not_wait_for_the_service(cx: &mut gpui::TestAppContext) {
        let (sender, receiver) = channel();
        let mut state = SystemNotificationState {
            initialized: true,
            commands: Some(sender),
            ..SystemNotificationState::new()
        };
        let notification = SystemNotification {
            tag: "thread".into(),
            title: "Finished".into(),
            body: "Ready for input".into(),
            actions: vec![],
            ..Default::default()
        };

        // No service consumes commands until after every UI call has returned.
        let mut tasks = [
            state.send(
                &cx.foreground_executor,
                &cx.background_executor,
                NotificationCommand::Show(notification.clone()),
            ),
            state.send(
                &cx.foreground_executor,
                &cx.background_executor,
                NotificationCommand::Dismiss("thread".into()),
            ),
            state.send(
                &cx.foreground_executor,
                &cx.background_executor,
                NotificationCommand::Show(notification.clone()),
            ),
        ];
        for task in &mut tasks {
            assert!(task.now_or_never().is_none());
        }

        let (commands, completions): (Vec<_>, Vec<_>) = receiver.try_iter().unzip();
        assert_eq!(
            commands,
            vec![
                NotificationCommand::Show(notification.clone()),
                NotificationCommand::Dismiss("thread".into()),
                NotificationCommand::Show(notification),
            ]
        );
        for completed in completions {
            completed
                .send(())
                .expect("caller is waiting for completion");
        }
        for task in tasks {
            task.await;
        }
    }
}
