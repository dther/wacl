#ifndef _SURFTCL_H_
#define _SURFTCL_H_

#include <tcl.h>

/*
 * The single source of truth for SurfTcl's version, in Tcl's own version
 * grammar (a = alpha, b = beta; see the `package` man page). The ES6 module
 * reads its VERSION export from here too, so nothing else needs updating
 * when this changes.
 */
#define SURFTCL_VERSION "0.1a1"

int SurfTcl_Init(Tcl_Interp *interp);           /* surftcl.c */
int SurfTcl_ChanInit(Tcl_Interp *interp);       /* surftclChan.c */
void SurfTcl_InstallNotifier(void);             /* surftclNotifier.c */
int SurfTcl_NextTimer(void);                    /* surftclNotifier.c */
int SurfTcl_OutOfTime(void);                    /* surftclLimit.c */
int SurfTcl_CheckLimit(Tcl_Interp *interp);     /* surftclLimit.c */
void SurfTcl_InstallMemoryLimit(void);          /* surftclLimit.c */

#endif /* _SURFTCL_H_ */
