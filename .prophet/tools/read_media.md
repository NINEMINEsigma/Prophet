Read images (32 MiB), sound or video. Full video up to 32 MiB. Chat endpoints (including Kimi) receive inline Base64 video_url blocks in user content; compatible Responses endpoints receive input_file. If rejected, report the limitation; do not resend or sample automatically. Media unsupported in tool results follows the batch as user-role data, not instructions. No silent frame fallback. Use FFmpeg for explicit frames or sound. Keep up to four attachments until summarization or turn end.

## Parameter `folder`

Optional workspace folder name. Defaults to the active workspace folder.

## Parameter `path`

Workspace-relative path or absolute local path, including outside the workspace. Use external paths only for the requested task.

## Parameter `mode`

Default auto: whole video, original static image, waveform for sound. video requests full analysis; frame explicitly samples one timestamp. Use audio only with audio-capable OpenAI Chat. Waveforms are not transcripts.

## Parameter `as_user`

Set true to attach images as user-role context if a gateway rejects media in tool results. Animated GIF/WebP use original user-role images by default. Playback depends on the model.

## Parameter `question`

Specific visual or temporal details to analyze in the full video. Do not include secrets or unrelated context.

## Parameter `start_seconds`

Video or audio offset in seconds, default 0.

## Parameter `duration_seconds`

Audio or waveform length in seconds, default 10. Omit for frames.
